"""Offline browser test for a local React form, no service."""
import json
import os
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright

PAGE = '<!doctype html><meta charset="utf-8"><main></main>'
BUNDLE = r"""const {buildSync}=require("esbuild");
const source=String.raw`
import React,{useState,useEffect,useRef} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {I18nProvider} from "./src/i18n/index";
import {SupervisionView} from "./src/views/SupervisionView";
import {useI18n} from "./src/i18n/index";
import {ToastProvider} from "./src/ui/Toast";
const ctx=${JSON.stringify(require("./tests/supervision-fixtures.mjs").adminContext())};
const pages=${JSON.stringify((()=>{
 const f=require("./tests/supervision-fixtures.mjs");
 const {parseHumanWorkerPage}=require("./src/human-model.ts");
 const items=[
  f.fleetWorker(1,{state:"terminal",last_observation:f.observation(9,{status:"exited",running:false,oom_killed:true})}),
  f.fleetWorker(2,{state:"running",allocation_inconsistent:true}),
  f.fleetWorker(3,{state:"running"}),f.fleetWorker(4,{state:"terminal"})];
 return {workers:[parseHumanWorkerPage(f.workersPage(items.slice(0,2),{has_more:true,next_cursor:"workers-2"})),
   parseHumanWorkerPage(f.workersPage(items.slice(2)))],
   brokers:[f.brokersPage([])],resources:[f.resourcesPage([],{has_more:true,next_cursor:"resources-2"}),f.resourcesPage([])]};
})())};
function sample(source,cursor){return pages[source][cursor?1:0]}
function Form({refresh=0,lang}){
 const {setLocale,toggleLocale}=useI18n();
 useEffect(()=>setLocale(lang),[lang,setLocale]);
 const api=React.useMemo(()=>{
   window.queues=[];
   window.queries=[];
   const read=source=>async(cursor,signal,limit)=>{
    receipts.push([source,cursor,limit]);
    if(!cursor){
     if(source==="workers" && window.delayed){
       const call=Promise.withResolvers();queues.push({...call,source,cursor,signal});
       return call.promise;
     }
     return sample(source,null)
    }
    const call=Promise.withResolvers();queues.push({...call,source,cursor,signal});
    return call.promise;
   };
   return {workers:read("workers"),resources:read("resources"),brokers:read("brokers")};
 },[]);
 return <ToastProvider><button id="outside" onClick={toggleLocale}>Lang</button>
    <SupervisionView api={api} context={ctx} refreshSignal={refresh} onSearchChange={v=>queries.push(v)}/>
  </ToastProvider>
}
window.finish=(n,mode)=>{
 const q=queues[n];
 if(mode==="ok")q.resolve(sample(q.source,q.cursor));
 else q.reject(new Error(mode==="empty"?" ":mode));
};
window.sample=sample;
const root=createRoot(document.querySelector("main"));
let props,revision=0;
function render(){flushSync(()=>root.render(<I18nProvider key={revision} initialLocale={props.lang}><Form {...props}/></I18nProvider>))}
window.draw=x=>{props=x;revision++;window.receipts=[];render()};
window.update=x=>{props={...props,...x};render()};
`;
// Derive the component styles from the two local stylesheets, entirely in memory.
const { readFileSync }=require("node:fs");
const { compile }=require("tailwindcss");
const { createHash }=require("node:crypto");
const hash=text=>createHash("sha256").update(text).digest("hex");
async function renderBundle(){
  const packet=buildSync({stdin:{contents:source,resolveDir:process.cwd(),loader:"tsx"},
    jsx:"automatic",platform:"browser",alias:{recharts:require("node:path").resolve("node_modules/recharts/umd/Recharts.js")},bundle:true,metafile:true,write:false,
    define:{"process.env.NODE_ENV":'"production"'}});
  const files=Object.keys(packet.metafile.inputs).filter(k=>/^src\/(ui\/[^/]+|components\/[^/]+|components\/charts\/[^/]+|views\/[^/]+|i18n\/index)\.tsx$/.test(k));
  const read=file=>readFileSync(file,"utf8");
  const input=read("src/styles/app.css").replace('@import "tailwindcss";',read("node_modules/tailwindcss/index.css"));
  const engine=await compile(input);
  const candidates=new Set();
  for(const path of files) {
    for(const found of read(path).matchAll(/"([^"\n]*)"/g)){
      for(const token of found[1].split(/\s+/)){
        if(token.length&&token.length<120)candidates.add(token);
      }
    }
  }
  const styles=engine.build([...candidates].sort());
  if(!styles.includes("dialog.ag-dialog")||styles.includes("@import ")||styles.includes("url("))throw Error("Styles not self-contained");
  const bundle=packet.outputFiles[0].text;
  process.stdout.write(JSON.stringify({bundle,styles,fingerprints:{source:hash(source),bundle:hash(bundle),styles:hash(styles),
    inputs:Object.fromEntries(files.map(path=>[path,hash(read(path))]))}}));
}
renderBundle().catch(err=>{console.error(err);process.exitCode=1;});
"""

def paint(page):
    page.evaluate("()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))")

def scenario(page, lang):
    log={}
    def snap(name):
        log[name]=page.evaluate("""()=>{
          const active=document.activeElement;
          const clean=list=>[...list].filter(n=>n.getClientRects().length>0);
          const text=sel=>clean(document.querySelectorAll(sel)).map(n=>n.innerText);
          const current=document.querySelector('[role=tab][aria-selected=true]');
          const tabs=clean(document.querySelectorAll('[role=tab]'));
          const labels=document.querySelector('[data-testid=supervision-search-input]');
          const buttons=clean(document.querySelectorAll('[data-testid^=supervision-more]'));
          const tables=clean(document.querySelectorAll("tbody tr"));
          return {locale:document.documentElement.lang,active:current?.dataset.testid,
            rows:tables.map(n=>n.cells[0].textContent),states:tables.map(n=>n.cells[1].textContent),
            current:current?.innerText,tabs:tabs.map(n=>[n.dataset.testid,n.innerText]),
            more:buttons.map(n=>[n.dataset.testid,n.getAttribute('aria-disabled')]),
            focus:active?.dataset.testid||active?.id||active?.nodeName,query:labels?.value,
            queries:queries.slice(),max:labels?.maxLength,alerts:text('[role=alert]'),
            regions:[...document.querySelectorAll('[aria-live="polite"],[role=status]')].map(n=>n.textContent),
            calls:receipts.slice(),pending:queues.map(x=>[x.source,x.cursor,x.signal.aborted])};
        }""")
    def show():
        page.evaluate("o=>draw(o)",dict(lang=lang))
        paint(page)
        paint(page)
    def key(k):
        page.keyboard.press(k)
        paint(page)
    def select(tab):
        page.get_by_test_id("supervision-tab-"+tab).click()
        paint(page)
    def more(tab,twice=False):
        page.get_by_test_id("supervision-more-"+tab).focus()
        key("Enter")
        if twice:key("Enter")
    def finish(n,mode):
        page.evaluate("o=>finish(o.n,o.mode)",dict(n=n,mode=mode))
        paint(page)
        paint(page)
    def switch():
        page.locator("#outside").click()
        paint(page)
        paint(page)
    def refresh(number):
        page.evaluate("n=>update({refresh:n})",number)
        paint(page)
        paint(page)
    def search(q):
        page.get_by_test_id("supervision-search-input").fill(q)
        paint(page)

    def remember():
        return page.evaluate("""()=>{
         const tr=document.querySelector('tbody tr');
         const button=tr.querySelector('button');
         button.focus();
         const text=tr.querySelector('td').firstChild;
         const sel=window.getSelection();
         sel.setBaseAndExtent(text,0,text,6);
         window.saved={tr,button,text};
         return {name:button.innerText,selected:sel.toString(),focused:button===document.activeElement};
        }""")
    def compare(name):
        snap(name)
        log[name]["kept"]=page.evaluate("""()=>{
          const tr=document.querySelector('tbody tr');
          const focus=document.activeElement;
          return {row:saved.tr===tr,on:saved.button===focus,text:window.getSelection().toString(),
              button:saved.button===tr?.querySelector("button"),active:focus.nodeName};
        }""")
    def delay():
        page.evaluate("()=>window.delayed=true")
    def release():
        page.evaluate("()=>window.delayed=false")
    def action(source):
        page.get_by_test_id("supervision-more-"+source).focus()
        key("Enter")
    def focus(name):
        snap(name)
        log[name]['target']=page.evaluate("""()=>{
         const active=document.activeElement;
         const rows=[...document.querySelectorAll("tbody tr")];
         const row=rows.indexOf(active.closest("tr"));
         const panel=active.closest('[role=tabpanel]');
         return [active.nodeName,active.dataset.testid||null,active.getAttribute('aria-disabled'),row,panel?.getAttribute("data-state")||null];
        }""")

    issues=[]
    def check(value,why):
        if not value:issues.append(why)
    def busy():
        return page.locator('[role="tabpanel"][data-state="active"]').get_attribute("aria-busy") if page.locator('[role="tabpanel"][data-state="active"]').count() else None
    for mode in ["same","row","error","empty","leave","page-control","resources-control","two"]:
        release()
        show()
        snap(mode+"-initial")
        if mode.endswith("-control"):
            tab="resources" if mode=="resources-control" else "workers"
            select(tab)
            page.get_by_test_id("supervision-more-"+tab).focus()
            paint(page)
        else:
            log[mode+"-position"]=remember()
            assert log[mode+"-position"]["focused"] and len(log[mode+"-position"]["selected"])==6
        delay()
        refresh(1)
        if mode=="two":
            refresh(2)
            finish(0,"Lecture remplacée")
        if mode.endswith("-control"):
            focus(mode+"-pending")
            more_id="supervision-more-"+tab
            check(log[mode+"-pending"]["target"]==["BUTTON",more_id,"true",-1,"active"],mode+" pending command")
            key("Enter")
            snap(mode+"-ignored")
            check(len(log[mode+"-ignored"]["pending"])==1,mode+" duplicated continuation")
        else:
            compare(mode+"-pending")
            v=log[mode+"-pending"]
            check(v["kept"]==dict(row=True,button=True,on=True,text=log[mode+"-position"]["selected"],active="BUTTON"),mode+" position during reload")
            check(len(v["rows"])==2 and v["states"]==log[mode+"-initial"]["states"],mode+" content during reload")
        check(busy()=="true",mode+" list not marked busy")
        if mode=="leave":search("docker")
        if mode in ["empty","row"]:
            page.evaluate("""mode=>{
              const response=sample("workers",null);
              const items=mode==='row'?[sample("workers","workers-2").items[1],response.items[1]]:[];
              queues[0].resolve({...response,items,next_cursor:null,has_more:false});
            }""",mode)
            paint(page)
            paint(page)
        else:finish(1 if mode=="two" else 0,"Lecture indisponible" if mode=="error" else "ok")
        if mode.endswith("-control"):
            focus(mode+"-done")
            check(log[mode+"-done"]["target"]==["BUTTON",more_id,"false",-1,"active"],mode+" after reload")
            release()
            action(tab)
            snap(mode+"-continued")
            check(len(log[mode+"-continued"]["pending"])==2,mode+" reactivation")
            finish(1,"ok")
            snap(mode+"-settled")
            check(not log[mode+"-settled"]["more"],mode+" completion")
        else:
            compare(mode+"-done")
            v=log[mode+"-done"]
            if mode in ["same","two"]:
                check(v["kept"]==dict(row=True,button=True,on=True,text=log[mode+"-position"]["selected"],active="BUTTON"),mode+" position lost after reload")
                assert len(v["rows"])==2 and not v["alerts"]
            elif mode=="leave":
                check(v["focus"]=="supervision-search-input" and v["query"]=="docker",mode+" focus stolen")
            elif mode=="error":assert v["alerts"] and not v["rows"]
            elif mode=="empty":assert not v["alerts"] and not v["rows"]
            elif mode=="row":assert len(v["rows"])==2 and not v["kept"]["row"] and v["states"][0]!=log[mode+"-initial"]["states"][0]
        check(busy()=="false",mode+" settled list")
    release()
    return log,issues

if __name__=="__main__":
    packet=json.loads(subprocess.check_output(["node","-e",BUNDLE],cwd=Path(__file__).resolve().parents[1],text=True))
    print("Packet",json.dumps(packet["fingerprints"],sort_keys=True))
    requests,errors,problems=[],[],[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True,executable_path=os.environ.get("CHROMIUM_PATH"),
          args=["--disable-background-networking","--disable-sync","--no-first-run","--disable-extensions",
                "--disable-component-update","--disable-default-apps","--disable-breakpad","--no-pings"])
        try:
            ctx=browser.new_context(offline=True,service_workers="block",reduced_motion="reduce")
            ctx.route("**/*",lambda route:route.abort())
            ctx.on("request",lambda req:requests.append(req.resource_type))
            page=ctx.new_page()
            page.on("pageerror",lambda e:errors.append(str(e)))
            page.set_default_timeout(3500)
            page.set_content(PAGE)
            page.add_style_tag(content=packet["styles"])
            page.add_script_tag(content=packet["bundle"])
            for width in [360,1080]:
                page.set_viewport_size(dict(width=width,height=660))
                for lang in ["fr","en"]:
                    page.mouse.move(1,1)
                    observed,issue=scenario(page,lang)
                    print(width,lang,json.dumps(observed,ensure_ascii=False))
                    if issue:problems.append((width,lang,issue))
        finally:
            print("Chromium",browser.version,"requests",requests,"errors",errors)
            browser.close()
    assert not requests and not errors
    assert not problems, problems
