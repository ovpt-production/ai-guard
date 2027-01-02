import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {parseHumanCapabilities} from "../src/capabilities-model.ts";
import {uuid,secondUuid} from "./human-fixtures.mjs";

const source=path=>readFileSync(new URL("../../"+path,import.meta.url),"utf8");
const profileSource=source("src/api/human/policy_tools.rs");
const defaults=source("src/qualify_g07_oauth.rs");
const demo=source("front/e2e/demos/helpers/demo-kit.ts");
const readArray=part=>[...part.matchAll(/"([^"]+)"/g)].map(m=>m[1]);
const values=[...profileSource.matchAll(/id:\s*"([^"]+)",\s*client:\s*"(claude_code|codex)",\s*auth_mode:\s*"([^"]+)",\s*label_fr:\s*"([^"]+)",\s*label_en:\s*"([^"]+)",\s*models:\s*vec!\[([^\]]+)\]/g)]
 .map(([,id,client,auth_mode,label_fr,label_en,raw])=>({id,client,auth_mode,label_fr,label_en,models:readArray(raw)}));
const date="2027-01-01T10:00:00Z";
const caps=(entries,mode="enterprise")=>({version:1,evaluated_at:date,deployment_mode:mode,caller_role:"admin",
 caller_capabilities:[],features:{guard_v1_enabled:true,aifm_mode2_enabled:true,persistent_sessions_enabled:true,
 multi_tenant_enabled:false,kubernetes_enabled:mode==="kubernetes",ai_assistant_enabled:false,ai_assistant_provider_label:null,
 enterprise_governance_enabled:true},decision_engine:{kind:"fixture",label:"Standard",selection_source:"default"},
 catalog:{security_presets:[],known_hosts:[],worker_images:[],ai_providers:entries,action_kinds:[],tenants:[],roles:[]},
 read_receipt:{request_id:uuid,audit_event_id:secondUuid,received_at:date}});
const parse=(arr,mode)=>parseHumanCapabilities(caps(arr,mode)).catalog.ai_providers;
test("E • comparer les quatre profils lus dans le catalogue et les modèles par défaut consommés par le parseur TypeScript",()=>{
 const pinned=Object.fromEntries([...defaults.matchAll(/pub const (PINNED_CLAUDE_MODEL|DEFAULT_CODEX_MODEL): &str = "([^"]+)";/g)].map(([,k,v])=>[k,v]));
 assert.equal(pinned.PINNED_CLAUDE_MODEL,"claude-haiku-5-5");assert.equal(pinned.DEFAULT_CODEX_MODEL,"gpt-6-luna");
 assert.equal(values.length,4);assert.equal(new Set(values.map(x=>x.id)).size,4);
 for(const mode of ["enterprise","local_compose","kubernetes"]){
  const decoded=parse(values,mode);
  assert.deepEqual(decoded.map(v=>v.models[0]),[pinned.PINNED_CLAUDE_MODEL,pinned.PINNED_CLAUDE_MODEL,pinned.DEFAULT_CODEX_MODEL,pinned.DEFAULT_CODEX_MODEL]);
  assert.ok(decoded.every(x=>x.label_fr.length&&x.label_en.length));
  assert.equal(decoded.some(x=>x.models.some(v=>v.startsWith("claude-sonnet-4-"))),false);
 }
});
test("E • le modèle choisi par la démo correspond à la première offre Codex et les deux noms des plafonds de génération restent distincts",()=>{
 const selected=demo.match(/"--ai-assistant-model",\s*"([^"]+)"/)?.[1];
 const active=parse(values).filter(x=>x.client==="codex");assert.equal(active.length,2);
 assert.equal(selected,"gpt-6-luna");assert.ok(active.every(x=>x.models[0]===selected));
 const backend=source("src/api/ai_assistant.rs");
 const modern=backend.match(/fn uses_openai_max_completion_tokens[\s\S]*?\n    \}/)?.[0]??"";
 const modelPrefixes=[...modern.matchAll(/starts_with\("([^"]+)"\)/g)].map(m=>m[1]);
 assert.ok(modelPrefixes.some(prefix=>selected.startsWith(prefix)));
 const declaration=backend.match(/fn build_request_body[\s\S]*?\n    \}/)?.[0]??"";
 const [one,two]=declaration.split("} else {");
 assert.ok(one.includes('"max_completion_tokens": 512'));assert.ok(!one.includes('"max_tokens": 512'));
 assert.ok(two.includes('"max_tokens": 512'));assert.ok(!two.includes('"max_completion_tokens": 512'));
});
test("E • les limites du catalogue distinguent le 64e choix, le 65e et un nom trop long",()=>{
 const choices=Array.from({length:64},(_,i)=>({...values[0],id:"profil-"+i,models:Array.from({length:64},(_,n)=>"modele-"+n)}));
 const output=parse(choices);assert.equal(output[63].models[63],"modele-63");
 assert.throws(()=>parse([...choices,{...values[0],id:"profil-64"}]));
 assert.throws(()=>parse([{...choices[0],models:[...choices[0].models,"modele-64"]}]));
 const full="m".repeat(128);assert.equal(parse([{...choices[0],models:[full]}])[0].models[0],full);
 assert.throws(()=>parse([{...choices[0],models:[full+"x"]}]));
});
