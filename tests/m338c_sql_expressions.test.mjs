import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createRequire} from 'node:module'

// Expression tests only. Projection onto synthetic scalar inputs does not
// prove reachability from the application or a complete database transaction.
// Keep the original operator, column aliases, NULL semantics and argument
// order. Bind placeholders are re-numbered for each isolated expression.
const pg = false
const selected = {"src/audit/broker_registry.rs":[[692,59,"where"],[724,115,"where"],[728,122,"where"],[758,101,"where"],[764,68,"where"],[1261,68,"where"]],"src/audit/broker_registry/checkpoint.rs":[[37,128,"join_on"]],"src/audit/broker_registry/federation.rs":[[31,77,"where"]],"src/audit/broker_registry/owned_checkpoint.rs":[[58,95,"where"],[58,178,"join_on"],[90,115,"join_on"],[90,136,"where"],[121,128,"join_on"]],"src/audit/broker_registry/owned_execution.rs":[[66,77,"where"],[87,42,"where"],[124,68,"where"],[160,53,"where"],[165,56,"where"],[243,78,"where"],[397,83,"where"],[626,56,"where"]],"src/audit/broker_registry/owned_provider_activity.rs":[[140,46,"where"],[244,56,"where"],[265,72,"where"]],"src/audit/broker_registry/owned_reconciliation.rs":[[20,92,"where"],[33,72,"where"]],"src/audit/broker_registry/owned_reservation.rs":[[252,46,"where"],[284,41,"where"],[406,53,"where"],[407,76,"join_on"],[408,24,"where"],[417,53,"join_on"],[418,14,"where"],[432,58,"join_on"],[433,10,"where"],[1197,66,"where"]],"src/audit/broker_registry/owned_supervision.rs":[[299,89,"join_on"],[299,110,"where"],[330,160,"join_on"]],"src/audit/capacity.rs":[[185,51,"where"]],"src/audit/control.rs":[[297,42,"where"],[1118,48,"where"],[1139,124,"join_on"],[1139,145,"where"],[1234,74,"is_not_null"],[1372,65,"where"],[1380,78,"where"],[1477,207,"where"],[1882,50,"where"],[2155,72,"where"]],"src/audit/fresh_tenant.rs":[[108,40,"where"]],"src/audit/fresh_tenant/catalog_origin.rs":[[19,68,"where"],[61,49,"where"]],"src/audit/fresh_tenant/native_activation.rs":[[81,43,"where"],[152,68,"where"]],"src/audit/guard_v1.rs":[[59,45,"where"],[79,39,"where"],[88,38,"where"],[100,38,"where"],[328,67,"where"],[329,67,"where"],[642,95,"where"],[658,95,"where"],[1823,30,"where"]],"src/audit/human.rs":[[137,57,"where"],[361,57,"where"],[439,57,"where"],[572,73,"where"],[722,62,"where"]],"src/audit/human/enterprise_governance.rs":[[166,59,"where"],[186,41,"where"]],"src/audit/human/guard_telemetry.rs":[[403,11,"where"],[552,54,"where"],[685,43,"join_on"],[1210,53,"where"],[1258,43,"join_on"],[1259,23,"where"],[1395,38,"join_on"],[1440,78,"where"],[1461,93,"where"],[1939,38,"join_on"],[2043,23,"where"],[2068,23,"where"],[2786,57,"where"],[2803,57,"where"]],"src/audit/human/m321_suite.rs":[[292,70,"where"],[565,66,"where"],[689,55,"where"],[755,49,"where"]],"src/audit/human/policy_tools.rs":[[147,54,"where"],[260,23,"where"]],"src/audit/human/recent.rs":[[99,62,"where"]],"src/audit/human/trends.rs":[[77,60,"where"]],"src/audit/human_brokers.rs":[[89,99,"where"]],"src/audit/human_memberships.rs":[[116,140,"join_on"],[227,56,"where"],[349,64,"where"]],"src/audit/human_modern.rs":[[309,78,"where"]],"src/audit/human_rights.rs":[[103,72,"where"],[125,38,"where"],[152,45,"where"],[255,38,"where"]],"src/audit/human_summary.rs":[[305,200,"join_on"],[305,235,"where"]],"src/audit/human_workers.rs":[[60,99,"where"]],"src/audit/kubernetes_admission/genesis.rs":[[81,68,"where"],[126,34,"where"],[276,38,"where"]],"src/audit/kubernetes_admission/mutations.rs":[[242,76,"where"],[354,76,"where"],[377,54,"where"],[377,118,"where"],[382,113,"where"]],"src/audit/kubernetes_admission/recovery.rs":[[109,59,"where"],[221,72,"where"]],"src/audit/kubernetes_admission/recovery_history.rs":[[13,33,"where"],[21,34,"where"]],"src/audit/kubernetes_admission/replay.rs":[[39,55,"where"],[125,37,"where"],[140,64,"where"],[153,72,"where"],[227,47,"where"],[231,33,"where"],[407,73,"where"]],"src/audit/kubernetes_session/control_recovery.rs":[[431,38,"where"],[820,66,"where"],[966,72,"where"]],"src/audit/kubernetes_session/effects.rs":[[149,45,"where"],[163,65,"where"],[164,71,"where"],[551,103,"where"],[568,75,"join_on"],[568,96,"where"],[590,75,"join_on"],[590,140,"is_not_null"],[644,72,"where"],[1058,44,"where"],[1368,154,"is_null"],[1381,84,"where"],[1412,80,"where"],[1472,38,"where"],[1480,37,"where"],[1515,68,"where"]],"src/audit/kubernetes_session/mutations.rs":[[362,66,"where"]],"src/audit/kubernetes_session/owned.rs":[[417,18,"where"]],"src/audit/kubernetes_session/replay.rs":[[61,147,"where"],[114,72,"where"],[155,34,"where"],[280,151,"where"],[280,215,"where"]],"src/audit/owned_session_stop.rs":[[43,72,"where"],[54,56,"where"],[77,54,"where"]],"src/audit/relay.rs":[[285,48,"where"],[292,51,"where"],[405,104,"join_on"],[405,125,"where"],[421,134,"where"],[421,145,"is_not_null"],[438,249,"is_not_null"],[530,157,"where"],[542,70,"where"],[557,159,"join_on"]],"src/audit/relay/retention.rs":[[13,125,"where"],[13,136,"is_not_null"]],"src/audit/relay_admission.rs":[[123,44,"where"],[284,135,"join_on"],[284,181,"where"],[532,69,"where"]],"src/audit/retention/ledger.rs":[[150,45,"where"]],"src/audit/retention/seal.rs":[[146,47,"where"],[172,69,"where"],[251,52,"where"],[361,72,"where"],[389,69,"where"],[400,71,"where"],[455,73,"where"],[496,103,"join_on"],[496,124,"where"]],"src/audit/retention/store.rs":[[594,56,"where"],[693,90,"join_on"],[864,51,"where"],[876,51,"where"],[1468,66,"where"],[1470,37,"where"],[1548,46,"where"],[1561,46,"where"],[1567,46,"where"],[1759,64,"where"],[1773,60,"where"],[1876,64,"where"],[2466,50,"where"],[2570,53,"where"]],"src/audit/session_message.rs":[[396,206,"where"],[425,61,"where"],[445,68,"where"],[454,72,"where"],[614,64,"where"],[662,54,"where"],[718,54,"where"],[738,53,"where"],[745,56,"where"],[1066,90,"where"],[1606,90,"where"],[1683,90,"where"]],"src/audit/session_message/expiry.rs":[[36,58,"where"],[60,54,"where"]],"src/audit/session_message/indexes.rs":[[57,45,"where"]],"src/audit/session_message/owned.rs":[[390,59,"where"],[671,57,"where"],[801,112,"where"],[989,60,"where"],[999,58,"where"]],"src/audit/session_message/pending.rs":[[17,54,"where"],[63,101,"where"]],"src/audit/session_message/rights.rs":[[13,92,"where"],[17,53,"where"]],"src/audit/session_message/timeline.rs":[[19,94,"join_on"],[19,139,"where"],[229,77,"where"]],"src/audit/session_prepare.rs":[[97,45,"where"],[116,72,"where"],[133,38,"where"],[488,62,"where"],[548,62,"where"],[1187,170,"where"],[1216,88,"where"],[1239,56,"where"],[1258,107,"join_on"],[1258,128,"where"],[1271,68,"where"]],"src/audit/session_prepare/catalog.rs":[[25,55,"is_null"],[57,68,"where"]],"src/audit/signed_checkpoint/evidence.rs":[[248,53,"where"]],"src/audit/supervision.rs":[[220,124,"join_on"],[220,145,"where"],[237,95,"join_on"],[237,116,"where"],[394,48,"where"],[416,62,"where"],[431,62,"where"],[448,57,"where"],[468,52,"where"],[481,59,"where"],[498,57,"where"],[517,28,"join_on"],[518,14,"where"],[587,28,"join_on"]],"src/audit/supervision/owned_admission.rs":[[139,64,"where"],[148,68,"where"],[184,56,"where"],[196,78,"where"],[284,54,"where"],[326,53,"where"],[383,66,"join_on"],[384,14,"where"],[655,54,"where"],[775,52,"where"]],"src/audit/workload.rs":[[287,44,"where"],[331,53,"where"],[353,135,"where"],[377,103,"where"],[384,68,"where"],[752,101,"where"],[776,61,"where"],[834,59,"where"]]}
const root = process.env.M338_SOURCE_ROOT || process.cwd()
let db
if (pg) {
 const {PGlite}=createRequire(resolve(process.env.M338_PGLITE_ROOT,'package.json'))('@electric-sql/pglite')
 db=new PGlite()
} else {
 const {DatabaseSync}=await import('node:sqlite')
 db=new DatabaseSync(':memory:')
}
test.after(async()=>await db.close())
const ident = '[A-Za-z_][A-Za-z_0-9]*'
const field = '(?:'+ident+'\\.)?'+ident
const marker = '(?:\\$[0-9]+|\\?[0-9]*|:'+ident+')'
const cast = '(?:::(?:text|uuid|bigint|integer|int|boolean|varchar|date|timestamptz)){0,2}'
const variable = '(?:'+field+'|'+marker+')'+cast
const constant = "(?:'[- ._a-zA-Z0-9]*'|-?[0-9]+|TRUE|FALSE)"
const blocked=/^(?:true|false|null|current_timestamp|now|select|any|all|check|when|as|and|or|if|else|then|where|with|on|table|end|range|in|by|group|order|raise|between|is|do|set|from|ts|using|index|cast|new|old|current_user|session_user|current_catalog|current_role|current_schema|user)$/i
const excluded=/rolname|session_user|scim_|password|secret|credential|signature|digest|algorithm|cipher|fingerprint|sha\d|access_token|jwt|auth_|authorization|privilege|bearer/i
const valueRE=new RegExp('^('+field+'|'+marker+')('+cast+')$','i')
const lhsRE=new RegExp('(?:^|[\\s,(=])('+variable+')\\s*$','i')
const fnRE=new RegExp('^(NULLIF|COALESCE|IFNULL)\\s*\\(\\s*('+variable+'(?:\\s*,\\s*'+variable+')*\\s*,\\s*(?:'+constant+'|'+variable+'))\\s*\\)','i')
const compareRE=new RegExp('^('+variable+')\\s*(=|<>|!=)\\s*('+variable+'|'+constant+')$','i')
const nullRE=new RegExp('^('+variable+')\\s+IS\\s+(NOT\\s+)?NULL$','i')
const literalRE=new RegExp('^'+constant+'$','i')
function operand(text){
 if(literalRE.test(text)){
  const value=text.startsWith("'")?text.slice(1,-1):/^(true|false)$/i.test(text)?text.toLowerCase():text
  return {constant:value,ref:text}
 }
 const value=valueRE.exec(text)
 if(!value||excluded.test(text))return
 const base=value[1]
 const arg=/^[$?:]/.test(base)
 const [table,col]=base.includes('.')?base.split('.'):['x_m338',base]
 if(!arg&&(blocked.test(table)||blocked.test(col)))return
 return {column:col,table,arg,ref:text,base,cast:value[2]}
}
// Return only a complete clause. Restrict joins to equality comparisons
// between two different synthetic tables. Never include a function call,
// quoted identifier, comment or subquery.
function parse(kind,left,right) {
 let args,op,rule
 if(kind==='is_null'||kind==='is_not_null'){
  const l=lhsRE.exec(left)
  const r=/^IS\s+(NOT\s+)?NULL\b/i.exec(right)
  if(!l||!r||Boolean(r[1])!==(kind==='is_not_null'))return
  args=[operand(l[1])];op=r[0];rule='null'
 } else if(['nullif','coalesce','ifnull'].includes(kind)) {
  const match=fnRE.exec(right)
  if(!match||match[1].toLowerCase()!==kind)return
  op=match[1]
  args=match[2].split(',').map(p=>operand(p.trim()))
  if(args.some(x=>x===undefined)||args.slice(0,-1).some(x=>x.constant!==undefined))return
  if(args.some(x=>x.cast))return
  rule=kind==='nullif'?'nullif':'coalesce'
  if(rule==='nullif'&&args.length!==2)return
 } else if(['where','join_on','case_when','pl_if','pl_elsif'].includes(kind)){
  const m=/^(WHERE|ON|WHEN|IF|ELSIF)\s+(.+?)(?=\s+\b(?:ORDER\s+BY|GROUP\s+BY|LIMIT|OFFSET|RETURNING|THEN|FOR\s+(?:UPDATE|SHARE)|LEFT\s+JOIN|INNER\s+JOIN|JOIN|WHERE|ON\s+CONFLICT|UNION|HAVING)\b|\s*[";)])/is.exec(right)
  if(!m)return
  const cond=m[2].trim()
  const cmp=compareRE.exec(cond)
  const nn=nullRE.exec(cond)
  if(cmp){args=[operand(cmp[1]),operand(cmp[3])];op=cmp[2];rule='eq'}
  else if(nn&&kind!=='join_on'){args=[operand(nn[1])];op=nn[2]?'IS NOT NULL':'IS NULL';rule='null'}
  else return
 } else return
 if(!args||args.some(a=>a===undefined)||args[0].constant!==undefined)return
 if(kind==='join_on'&&(args[1].arg||args[0].arg||args[1].constant!==undefined||args[1].table===args[0].table))return
 if(args.some(a=>a.ref.includes('--')||a.ref.includes('/*')))return
 const free=args.filter(a=>a.constant===undefined)
 if(new Set(free.map(a=>a.base)).size!==free.length)return
 if(free.some(x=>x.table==='x_m338')&&free.some(x=>x.table!=='x_m338')&&free.filter(x=>!x.arg).some(x=>x.table==='x_m338'))return
 const literal=args.at(-1).constant
 const type=free.map(x=>x.cast).filter(Boolean).join('').toLowerCase()
 if(type&&!pg)return
 if(type&&rule==='eq'&&literal!==undefined)return
 const numeric=literal!==undefined&&!args.at(-1).ref.startsWith("'")&&/^-?\d+$/.test(literal)
 const bool=literal!==undefined&&!args.at(-1).ref.startsWith("'")&&!numeric
 if(numeric&&(!Number.isSafeInteger(Number(literal))||Math.abs(Number(literal))>1000000000))return
 const sqlType=type.includes('uuid')?'uuid':type.includes('boolean')||bool?'boolean':type.includes('date')||type.includes('timestamptz')?'date':type.match(/int/)||numeric?'bigint':'text'
 if(sqlType==='boolean'&&!pg)return
 const vals={
  uuid:['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'],
  date:['2027-01-01','2026-12-31'],
  boolean:[true,false],bigint:[0,1,2,3],text:['codex-m338-A','codex-m338-B','codex-m338-C','codex-m338-D']
 }[sqlType]
 if(free.length>vals.length)return
 const markerType=pg?sqlType:(sqlType==='bigint'?'integer':'text')
 function render(){
  const columns=new Map(),tableOrder=new Set()
  let count=0
  const refs=args.map(x=>{
   if(x.constant!==undefined)return x.ref
   const v=pg?'$'+(++count)+'::'+markerType:'?'+(++count)
   if(x.arg)return '('+v+')'+x.cast
   if(!columns.has(x.table))columns.set(x.table,[])
   columns.get(x.table).push(v+' AS "'+x.column.toLowerCase()+'"')
   tableOrder.add(x.table)
   return x.ref
  })
  const inputs=[...tableOrder].map(t=>'(SELECT '+columns.get(t).join(',')+') AS "'+t.toLowerCase()+'"')
  let from=inputs.length?' FROM '+inputs.join(' CROSS JOIN '):''
  let expr
  if(rule==='eq')expr=refs[0]+' '+op+' '+refs[1]
  if(rule==='null')expr=refs[0]+' '+op
  if(rule==='coalesce'||rule==='nullif')expr=op+'('+refs.join(',')+')'
  if(kind==='where')return 'SELECT 1 AS result'+from+' WHERE '+expr
  if(kind==='join_on')return 'SELECT 1 AS result FROM '+inputs.join(' JOIN ')+' ON '+expr
  if(['case_when','pl_if','pl_elsif'].includes(kind))return 'SELECT CASE WHEN '+expr+' THEN 1 ELSE 0 END AS result'+from
  return 'SELECT '+expr+' AS result'+from
 }
 let cases=[]
 const target=numeric?Number(literal):bool?literal==='true':literal
 if(rule==='null'){
  const not=/NOT/i.test(op)
  cases=[[[null],!not,not?1:0],[[vals[0]],not,not?0:1]]
 } else if(rule==='eq'||rule==='nullif'){
  const same=op==='='
  const value=literal!==undefined?target:vals[0]
  const other=vals.find(v=>v!==value)
  if(other===undefined)return
  for(const [a,match] of [[value,true],[other,false]]){
   const params=literal===undefined?[a,value]:[a]
   const truth=match===same
   cases.push([params,rule==='eq'?truth:match?null:other,rule==='eq'?(truth?0:1):match?0:1])
  }
 } else {
  for(let i=0;i<free.length;i++){
   cases.push([free.map((_,k)=>k<i?null:vals[k]),vals[i],i])
  }
  cases.push([free.map(()=>null),literal===undefined?null:target,free.length])
 }
 return {stmt:render(),cases,rule}
}
const sources=new Map()
function classify(file,line,col,kind) {
 if(!sources.has(file))sources.set(file,readFileSync(resolve(root,file)).toString().split('\n'))
 const bytes=sources.get(file)
 const left=Buffer.from(bytes[line-1]).subarray(0,col-1).toString().slice(-125)
 const right=(Buffer.from(bytes[line-1]).subarray(col-1).toString()+'\n'+bytes.slice(line,line+5).join('\n')).slice(0,1250).replace(/\\\r?\n/g,' ')
 return parse(kind,left,right)
}
async function check(spec,kind,anchor){
 const observed=[]
 for(const [values,expected,arm] of spec.cases){
  let rows
  if(pg)rows=(await db.query(spec.stmt,values)).rows
  else{
   const prepared=db.prepare(spec.stmt)
   rows=prepared.all(Object.fromEntries(values.map((v,i)=>['?'+(i+1),v])))
  }
  let result
  if(kind==='where'||kind==='join_on')result=rows.length===1
  else if(spec.rule==='eq'||spec.rule==='null')result=Boolean(rows[0].result)
  else result=rows[0].result
  assert.equal(result,expected,anchor)
  observed.push(arm)
 }
 return observed
}
for(const [file,points] of Object.entries(selected)){
 test('Scalar conditions '+file,async()=>{
  const results=[]
  for(const [line,col,kind] of points){
   const spec=classify(file,line,col,kind)
   assert.ok(spec,'Statement shape changed: '+file+':'+line)
   const result=await check(spec,kind,file+':'+line+':'+col)
   results.push([line,col,kind,result])
  }
  console.log('M338_SQL_EXPRESSION '+JSON.stringify([file,results]))
 })
}
