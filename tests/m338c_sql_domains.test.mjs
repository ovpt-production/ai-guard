import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

// M338 C. Execute unmodified, single-column CHECK expressions at their domain
// boundaries in a temporary in-memory table. Never execute the enclosing file.
// A changed source position requires reconciling the inventory before replay.
const dialect = "sqlite"
const selected = {"src/aifm/store.rs":[[60,35]],"src/audit.rs":[[574,48],[575,89],[575,171]],"src/audit/broker_registry.rs":[[37,74]],"src/audit/control.rs":[[82,66],[87,214]],"src/audit/guard_v1.rs":[[27,67],[27,204],[32,190],[37,248]],"src/audit/kubernetes_admission.rs":[[52,163],[52,305],[52,354],[52,401],[52,456],[52,506]],"src/audit/kubernetes_session.rs":[[35,89],[40,219],[40,372],[40,450],[40,497],[40,619]],"src/audit/kubernetes_session/effects.rs":[[41,84],[46,269],[46,355],[46,485],[56,246]],"src/audit/relay.rs":[[21,390],[21,522]],"src/audit/retention/ledger.rs":[[31,78],[31,285],[31,574]],"src/audit/review_binding.rs":[[11,159],[11,216],[11,276]],"src/audit/session_message.rs":[[71,364]],"src/audit/session_prepare.rs":[[50,208]],"src/audit/supervision.rs":[[19,70]],"src/audit/workload.rs":[[29,67]]}
const root = process.env.M338_SOURCE_ROOT || process.cwd()
const pg = dialect === 'postgres'
let db
if (pg) {
  const {PGlite} = createRequire(resolve(process.env.M338_PGLITE_ROOT, 'package.json'))('@electric-sql/pglite')
  db = new PGlite()
} else {
  const {DatabaseSync} = await import('node:sqlite')
  db = new DatabaseSync(':memory:')
}
test.after(async () => { await db.close() })
const IDENT = /^[A-Za-z_][A-Za-z_0-9]*$/
function expression(text) {
  const found = /^CHECK\s*\(/i.exec(text)
  assert.ok(found, 'Rebuild source coordinates of CHECK')
  let depth = 1, i = found[0].length, quote = false
  for (; i < text.length && i < found[0].length+2048; i++) {
    if (text[i] === "'") quote = !quote
    if (quote) continue
    if (text[i] === '(') depth++
    if (text[i] === ')' && --depth === 0) break
  }
  assert.equal(depth,0)
  return text.slice(found[0].length, i).trim()
}
const relations = {'>':(a,b)=>a>b,'<':(a,b)=>a<b,'>=':(a,b)=>a>=b,'<=':(a,b)=>a<=b,'=':(a,b)=>a===b,'<>':(a,b)=>a!==b,'!=':(a,b)=>a!==b}
function domain(raw) {
  // A deliberately closed grammar. No subqueries, variables, extensions,
  // user functions, date expressions, comments or concatenation.
  if (!/^[\w\s.,<>=!'():-]+$/.test(raw) || /--/.test(raw)) return
  const optional=/^([A-Za-z_]\w*)\s+IS\s+(NOT\s+)?NULL\s+(OR|AND)\s+(.+)$/is.exec(raw)
  if (optional && Boolean(optional[2]) !== (optional[3].toUpperCase()==='AND')) return
  const body=optional ? optional[4] : raw
  const arm=/^([A-Za-z_]\w*)\s+IN\s*\(\s*((?:'[-. A-Za-z_0-9]+'|-?\d+)(?:\s*,\s*(?:'[-. A-Za-z_0-9]+'|-?\d+))*)\s*\)$/i.exec(body)
  const choices=[]
  let col, type
  if (arm) {
    col=arm[1]
    const literals=arm[2].split(',').map(x=>x.trim())
    const asText=literals.every(s=>s.startsWith("'"))
    if(!asText && literals.some(s=>s.startsWith("'")))return
    const values=literals.map(s=>asText?s.slice(1,-1):Number(s))
    if(!asText && values.some(n=>!Number.isSafeInteger(n)))return
    const missing = asText?'__codex_m338_outside__':Math.min(...values)-1
    if(values.includes(missing))return
    type=asText?'TEXT':'BIGINT'
    for(const v of values)choices.push([v,true])
    choices.push([missing,false])
  } else {
    const rel=/^(.+?)\s*(?:([<>!]=|<>|[<>=])\s*(-?\d+)|\s+BETWEEN\s+(-?\d+)\s+AND\s+(-?\d+))$/is.exec(body)
    if(!rel)return
    const lhs=rel[1].trim()
    const length=/^(length|char_length|octet_length)\(\s*(?:(?:btrim|trim)\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))\s*\)$/i.exec(lhs)
    if(!length && !IDENT.test(lhs))return
    col=length?(length[2]||length[3]):lhs
    type=length?'TEXT':'BIGINT'
    const bounds=rel[2]?[Number(rel[3])]:[Number(rel[4]),Number(rel[5])]
    if(bounds.some(n=>!Number.isSafeInteger(n)||Math.abs(n)>=Number.MAX_SAFE_INTEGER-1||length&&Math.abs(n)>65536))return
    const allowed=n=> rel[2]?relations[rel[2]](n,bounds[0]):n>=bounds[0]&&n<=bounds[1]
    for(const n of new Set([0,...bounds.flatMap(v=>[v-1,v,v+1])])) {
      if(length && n<0)continue
      choices.push([length?'a'.repeat(n):n,allowed(n)])
    }
    if(length) {
      const byBytes=length[1].toLowerCase()==='octet_length'
      for(const token of ['é','éç','a😀','a ','  ']) {
        const used=length[2]?token.trim():token
        const n=byBytes?Buffer.byteLength(used):Array.from(used).length
        choices.push([token,allowed(n)])
      }
    }
  }
  if(optional && optional[1]!==col)return
  if(!IDENT.test(col)||/digest|credential|secret|auth|algorithm|sha\d|password|cipher|signature|jwt|permit|scope_role|privilege|fingerprint/i.test(col))return
  choices.push([null,!(optional&&optional[2])])
  if(!choices.some(([,ok])=>!ok)||!choices.some(([v,ok])=>v!==null&&ok))return
  return {col,type,choices}
}
async function exec(sql) {
  if(pg)await db.exec(sql)
  else db.exec(sql)
}
async function check(raw,anchor) {
  const spec=domain(raw)
  assert.ok(spec, 'Unsupported CHECK at '+anchor)
  const {col,type,choices}=spec
  await exec('CREATE TEMP TABLE m338_check('+col+' '+type+' CHECK ('+raw+'))')
  let yes=0,no=0
  try {
    for(const [v,want] of choices) {
      let admitted=true
      try {
        if(pg)await db.query('INSERT INTO m338_check VALUES ($1)',[v])
        else db.prepare('INSERT INTO m338_check VALUES (?)').run(v)
      } catch(e) {
        if(pg?e.code!=='23514':!(e.errcode===275||e.message.startsWith('CHECK constraint failed')))throw e
        admitted=false
      }
      assert.equal(admitted,want,anchor+' value '+(typeof v==='string'?'length '+v.length:String(v)))
      if(admitted)yes++;else no++
    }
    assert.ok(yes>0&&no>0)
    return [yes,no]
  } finally {await exec('DROP TABLE m338_check')}
}
for(const [file,points] of Object.entries(selected)) {
  test('SQL domain boundaries '+file,async()=>{
    const lines=readFileSync(resolve(root,file)).toString().split('\n')
    let observed=[]
    for(const [line,col] of points) {
      const prefix=Buffer.from(lines[line-1]).subarray(col-1).toString()
      const text=prefix+'\n'+lines.slice(line,line+8).join('\n')
      const raw=expression(text)
      observed.push([line,col,...await check(raw,file+':'+line+':'+col)])
    }
    assert.equal(observed.length,points.length)
    console.log('M338_SQL_OBS '+JSON.stringify([file,observed]))
  })
}
