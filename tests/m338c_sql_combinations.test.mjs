import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createRequire} from 'node:module'

// Composite predicate only. Independent operands stand for SQL columns and
// bound values. The test asserts a positive row and removes that row by
// inverting each conjunct individually, with all other terms unchanged.
const pg = false
const selected = {"src/audit/broker_registry/checkpoint.rs":[[37,149,"where"]],"src/audit/broker_registry/owned_checkpoint.rs":[[121,149,"where"]],"src/audit/broker_registry/owned_provider_activity.rs":[[256,63,"where"]],"src/audit/broker_registry/owned_supervision.rs":[[330,181,"where"]],"src/audit/control.rs":[[1472,215,"where"]],"src/audit/fresh_tenant/flow_genesis.rs":[[50,54,"join_on"]],"src/audit/human.rs":[[459,86,"where"]],"src/audit/human/guard_telemetry.rs":[[418,52,"where"],[1392,26,"join_on"],[1936,26,"join_on"],[2728,42,"join_on"],[2731,39,"where"]],"src/audit/human/m321_suite.rs":[[256,65,"where"]],"src/audit/human/policy_tools.rs":[[79,52,"where"],[118,18,"join_on"],[121,15,"where"],[257,26,"join_on"],[344,27,"where"]],"src/audit/kubernetes_admission/replay.rs":[[63,209,"where"]],"src/audit/kubernetes_session/effects.rs":[[590,97,"where"],[958,70,"where"],[1048,82,"where"],[1368,83,"where"],[1403,69,"where"],[1432,114,"where"]],"src/audit/kubernetes_session/replay.rs":[[96,353,"where"]],"src/audit/owned_session_stop.rs":[[127,45,"where"]],"src/audit/relay.rs":[[557,180,"where"]],"src/audit/retention/ledger.rs":[[141,52,"where"]],"src/audit/retention/seal.rs":[[439,96,"where"]],"src/audit/session_message.rs":[[132,52,"where"],[136,52,"where"],[1200,60,"where"]],"src/audit/session_message/expiry.rs":[[284,109,"where"]],"src/audit/session_message/owned.rs":[[951,56,"where"]],"src/audit/session_message/rights.rs":[[13,47,"join_on"]],"src/audit/session_prepare.rs":[[105,52,"where"]],"src/audit/supervision.rs":[[588,14,"where"]],"src/audit/supervision/owned_admission.rs":[[333,14,"where"]]}
const root = process.env.M338_SOURCE_ROOT || process.cwd()
let db
if(pg){
 const {PGlite}=createRequire(resolve(process.env.M338_PGLITE_ROOT,'package.json'))('@electric-sql/pglite')
 db=new PGlite()
} else {
 const {DatabaseSync}=await import('node:sqlite')
 db=new DatabaseSync(':memory:')
}
test.after(async()=>await db.close())
const ident='[a-zA-Z_][a-zA-Z_0-9]*'
const field='(?:'+ident+'\\.)?'+ident
const ph='(?:\\$[0-9]+|\\?[0-9]*|:'+ident+'|%s|%\\('+ident+'\\)s)'
const cast='(?:::(?:text|uuid|bigint|int|integer|boolean|varchar)){0,2}'
const variable='(?:'+field+'|'+ph+')'+cast
const constant="(?:'[-. A-Za-z_0-9]*'|-?[0-9]+|TRUE|FALSE)"
const bad=/secret|password|credential|signature|digest|algorithm|cipher|fingerprint|sha\d|access_token|jwt|auth_|authorization|privilege|bearer|session_user|current_user|current_role|rolname|scim_/i
const reserved=/^(?:true|false|null|current_timestamp|now|select|any|all|check|when|as|and|or|if|else|then|where|with|on|table|end|range|in|by|group|order|raise|between|is|do|set|from|ts|using|index|cast|new|old|user|current|returning|into|union|isnull|insert|delete|update|join|execute|load|pragma|like|add|not|distinct|values)$/i
const refRE=new RegExp('^('+field+'|'+ph+')('+cast+')$','i')
const constRE=new RegExp('^'+constant+'$','i')
const cmpRE=new RegExp('^('+variable+')\\s*(=|<>|!=|>=|<=|>|<)\\s*('+variable+'|'+constant+')$','i')
const nullRE=new RegExp('^('+variable+')\\s+IS\\s+(NOT\\s+)?NULL$','i')
const inRE=new RegExp('^('+variable+')\\s+(NOT\\s+)?IN\\s*\\(\\s*('+constant+'(?:\\s*,\\s*'+constant+')*)\\s*\\)$','i')
const boolRE=new RegExp('^(NOT\\s+)?('+field+')$','i')
function fieldRef(text) {
 const m=refRE.exec(text)
 if(!m||bad.test(text))return
 const code=m[1]
 const parts=code.split('.')
 if(parts.some(x=>reserved.test(x)))return
 return {code,cast:m[2],raw:text}
}
function literal(text){
 if(!constRE.test(text))return
 if(text.startsWith("'"))return {v:text.slice(1,-1),kind:'text'}
 if(/^(true|false)$/i.test(text))return {v:text.toLowerCase()==='true',kind:'boolean'}
 const n=Number(text)
 if(Math.abs(n)>1e12)return
 return {v:n,kind:'bigint'}
}
function atom(text){
 if(text.startsWith('(')&&text.endsWith(')'))text=text.slice(1,-1).trim()
 const cmp=cmpRE.exec(text), nil=nullRE.exec(text), inside=inRE.exec(text), bool=boolRE.exec(text)
 if(!cmp&&!nil&&!inside&&!bool)return
 const x=fieldRef(cmp?cmp[1]:nil?nil[1]:inside?inside[1]:bool[2])
 if(!x)return
 const literalY=cmp?literal(cmp[3]):undefined
 const y=cmp&&!literalY?fieldRef(cmp[3]):undefined
 if(cmp&&!literalY&&!y)return
 const list=inside?inside[3].split(',').map(s=>literal(s.trim())):null
 if(list&&(list.some(v=>!v)||new Set(list.map(v=>v.kind)).size!==1))return
 const rawType=(x.cast+(y?.cast||'')).toLowerCase()
 if(rawType&&!pg)return
 if(rawType&&(inside||literalY))return
 const kind=literalY?.kind||list?.[0].kind||(rawType.includes('uuid')?'uuid':rawType.includes('boolean')||bool?'boolean':rawType.includes('int')?'bigint':'text')
 if(kind==='boolean'&&!pg)return
 const pair=kind==='uuid'?['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222']:kind==='boolean'?[false,true]:kind==='bigint'?[1,2]:['codex-m338-a','codex-m338-b']
 if(nil)return {args:[x],kind,yes:[nil[2]?pair[0]:null],no:[nil[2]?null:pair[0]],render:([lhs])=>lhs+(nil[2]?' IS NOT NULL':' IS NULL')}
 if(bool)return {args:[x],kind,yes:[!bool[1]],no:[!!bool[1]],render:([lhs])=>(bool[1]?'NOT ':'')+lhs}
 if(inside){
  const first=list[0].v
  const other=kind==='bigint'?Math.min(...list.map(v=>v.v))-1:pair.find(a=>!list.some(v=>v.v===a))
  if(other===undefined)return
  return {args:[x],kind,yes:[inside[2]?other:first],no:[inside[2]?first:other],render:([lhs])=>lhs+(inside[2]?' NOT IN (':' IN (')+inside[3]+')'}
 }
 const op=cmp[2]
 const a=literalY?literalY.v:pair[0]
 const b=pair.find(x=>x!==a)
 let yes=[a],no=[b]
 if(op==='!='||op==='<>')[yes,no]=[no,yes]
 else if(op!=='='){
  if(kind!=='bigint'||x.cast||y?.cast)return
  const delta=op.includes('>')?1:-1
  yes=[a+(op.includes('=')?0:delta)]; no=[a+(op.includes('=')?-delta:0)]
 }
 if(y){yes.push(a);no.push(a)}
 return {args:y?[x,y]:[x],kind,yes,no,render:refs=>refs[0]+' '+op+' '+(y?refs[1]:cmp[3])}
}
function endOfPredicate(s) {
 // End only at a known host string boundary, top-level close parenthesis,
 // statement end, or following clause. Reject comments and OR expressions.
 let quote=false,level=0
 for(let i=0;i<s.length;i++){
  const c=s[i]
  if(c==="'"){quote=!quote;continue}
  if(quote)continue
  if(c==='('){level++;continue}
  if(c===')'){if(!level)return i;level--;continue}
  if(level)continue
  if(c==='"'||c===';')return i
  if(/\s/.test(c)&&/^\s+(?:ORDER\s+BY|GROUP\s+BY|LIMIT|OFFSET|RETURNING|THEN|FOR\s+(?:UPDATE|SHARE)|LEFT\s+JOIN|INNER\s+JOIN|JOIN|WHERE|ON\s+CONFLICT|UNION|HAVING)\b/i.test(s.slice(i)))return i
 }
 return -1
}
function parse(kind,right) {
 const head=/^(WHERE|ON|WHEN|IF|ELSIF|HAVING)\s+/i.exec(right)
 if(!head)return
 const rest=right.slice(head[0].length), end=endOfPredicate(rest)
 if(end<0||end>1600)return
 const expression=rest.slice(0,end).trim()
 if(/--|\/\*|\*\/|\bOR\b/i.test(expression)||bad.test(expression))return
 const components=expression.split(/\s+AND\s+/i).map(x=>atom(x.trim()))
 if(components.length<2||components.some(x=>!x))return
 // Only independent inputs can be flipped one by one without contradicting
 // another conjunct. Clauses with dependencies remain outside this fixture.
 const keys=components.flatMap(c=>c.args.map(x=>x.code)).filter(k=>!['?','%s'].includes(k))
 if(new Set(keys).size!==keys.length)return
 const fieldNames=new Set(),cols=new Map()
 let p=0
 const pieces=components.map(c=>{
  const refs=c.args.map(x=>{
   const param=pg?'$'+(++p)+'::'+c.kind:'?'+(++p)
   if(/^[?$:%]/.test(x.code))return '('+param+')'+x.cast
   const [tab,col]=x.code.includes('.')?x.code.split('.'):['m338_input',x.code]
   if(!cols.has(tab))cols.set(tab,[])
   if(fieldNames.has(col)&&tab==='m338_input')return null
   fieldNames.add(col)
   cols.get(tab).push(param+' AS "'+col.toLowerCase()+'"')
   return x.raw
  })
  return refs.includes(null)?null:c.render(refs)
 })
 if(pieces.includes(null)||(cols.has('m338_input')&&cols.size>1))return
 const args=[...cols].map(([table,fields])=>'(SELECT '+fields.join(',')+') AS "'+table.toLowerCase()+'"')
 const guard=pieces.join(' AND ')
 let sql
 if(kind==='join_on'){
  if(args.length!==2)return
  sql='SELECT 1 AS checked FROM '+args.join(' JOIN ')+' ON '+guard
 } else {
  sql='SELECT 1 AS checked'+(args.length?' FROM '+args.join(' CROSS JOIN '):'')+' WHERE '+guard
 }
 let cases=[]
 for(let i=-1;i<components.length;i++)cases.push(components.flatMap((c,j)=>i===j?c.no:c.yes))
 return {sql,cases}
}
const sources=new Map()
function read(file,line,col,kind) {
 if(!sources.has(file))sources.set(file,readFileSync(resolve(root,file)).toString().split('\n'))
 const bytes=sources.get(file)
 const right=(Buffer.from(bytes[line-1]).subarray(col-1).toString()+'\n'+bytes.slice(line,line+23).join('\n')).slice(0,2000).replace(/\\\r?\n/g,' ')
 return parse(kind,right)
}
async function check(spec,anchor){
 for(const [index,values] of spec.cases.entries()){
  let rows
  if(pg)rows=(await db.query(spec.sql,values)).rows
  else rows=db.prepare(spec.sql).all(Object.fromEntries(values.map((v,i)=>['?'+(i+1),v])))
  assert.equal(rows.length,index===0?1:0,anchor+' variation '+index)
 }
 return spec.cases.length
}
for(const [file,points] of Object.entries(selected)){
 test('Conjunctions '+file,async()=>{
  const results=[]
  for(const [line,col,kind] of points){
   const spec=read(file,line,col,kind)
   assert.ok(spec,'Clause changed: '+file+':'+line)
   const result=await check(spec,file+':'+line+':'+col)
   results.push([line,col,kind,result])
  }
  console.log('M338_SQL_AND '+JSON.stringify([file,results]))
 })
}
