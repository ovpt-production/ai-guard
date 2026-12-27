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
function Form({refresh=0,lang,opener}){
 const {setLocale,toggleLocale}=useI18n();
 useEffect(()=>setLocale(lang),[lang,setLocale]);
 const api=React.useMemo(()=>{
   window.queues=[];
   window.queries=[];
   const read=source=>async(cursor,signal,limit)=>{
    receipts.push([source,cursor,limit]);
    const reading=window.scene;
    if(reading.failure===source)throw new Error(source==="resources"?"Données annexes retardées":"Lecture principale retardée");
    if(source==="workers" && !cursor){
     const result=sample(source,null);
     const [a,b]=result.items;
     const c=sample(source,"workers-2").items[0];
     if(reading.rows==="moved")return {...result,items:[{...b,state:"terminal"},a]};
     if(reading.rows==="gone")return {...result,items:[c,a]};
    }
    if(!cursor)return sample(source,null);
    const call=Promise.withResolvers();queues.push({...call,source,cursor,signal});
    return call.promise;
   };
   return {workers:read("workers"),resources:read("resources"),brokers:read("brokers")};
 },[]);
 return <ToastProvider><button id="outside" onClick={toggleLocale}>Lang</button>
    <SupervisionView api={api} context={ctx}
       initialTarget={opener?{kind:"worker",id:pages.workers[opener>2?1:0].items[(opener-1)%2].worker_id}:undefined} refreshSignal={refresh} onSearchChange={v=>queries.push(v)}/>
  </ToastProvider>
}
window.finish=(n,mode)=>{
 const q=queues[n];
 if(mode==="ok")q.resolve(sample(q.source,q.cursor));
 else q.reject(new Error(mode==="empty"?" ":mode));
};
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

    issues=[]
    def check(value,why):
        if not value:issues.append(why)
    def scene(failure="none",rows="same"):
        page.evaluate("o=>window.scene=o",dict(failure=failure,rows=rows))
    def enter(target=None):
        page.evaluate("o=>draw(o)",dict(lang=lang,opener=target))
        paint(page)
        paint(page)
        paint(page)
    def open_second():
        page.locator("tbody tr").nth(1).locator("button").click()
        paint(page)
        paint(page)
    def report(label):
        snap(label)
        state=log[label]
        state["detail"]=page.evaluate("""()=>{
         const d=document.querySelector('[data-testid="supervision-inspection-drawer"][open]');
         const heading=d?.querySelector("h2")?.innerText;
         const card=d?.querySelector("section[aria-label]")?.innerText||"";
         const status=["Finished","Running","Terminé","En cours"].find(s=>card.includes(s));
         return {title:heading||null,state:status||null,open:!!d}
        }""")
        return state
    def point(label,index,status):
        v=report(label)
        title=("Worker Docker #" if lang=="fr" else "Docker Worker #")+str(index)
        wanted={"title":title,"state":status,"open":True}
        check(v["detail"]==wanted,label+" expected "+repr(wanted)+" got "+repr(v["detail"]))
        return v
    def independently(v):
        assert len(v["alerts"])==1 and "Données annexes retardées" in v["alerts"][0]
        assert len(v["rows"])==2 and v["tabs"][0][1].endswith("2") and v["tabs"][2][1].endswith("—")
    live,done=("En cours","Terminé") if lang=="fr" else ("Running","Finished")
    scene()
    enter(2)
    point("selected",2,live)
    scene("resources")
    enter(2)
    v=point("partial",2,live)
    independently(v)
    scene("workers")
    enter(2)
    v=report("own-failure")
    assert not v["detail"]["open"] and len(v["rows"])==0 and len(v["alerts"])==1
    missing="L’élément choisi est hors de la liste chargée." if lang=="fr" else "The selected item is not in the loaded list."
    assert missing not in v["regions"]
    scene()
    refresh(1)
    point("own-recovery",2,live)
    scene("resources")
    enter(3)
    v=report("missing")
    independently(v)
    check(not v["detail"]["open"] and missing in v["regions"],"absent target with a valid source")
    open_second()
    point("manual",2,live)
    key("Escape")
    paint(page)
    assert not report("closed")["detail"]["open"]
    scene("none","gone")
    refresh(1)
    v=report("superseded")
    check(not v["detail"]["open"] and missing not in v["regions"],"manual choice was not consumed")
    for changed in ["same","moved","gone"]:
        scene()
        enter()
        open_second()
        point(changed+"-before",2,live)
        scene("resources",changed)
        refresh(1)
        if changed=="gone":
            v=report(changed+"-after")
            assert not v["detail"]["open"]
        else:v=point(changed+"-after",1 if changed=="moved" else 2,done if changed=="moved" else live)
        independently(v)
        scene("none",changed)
        refresh(2)
        if changed=="gone":
            v=report(changed+"-restored")
            assert not v["detail"]["open"]
        else:v=point(changed+"-restored",1 if changed=="moved" else 2,done if changed=="moved" else live)
        assert not v["alerts"]
    scene()
    enter()
    open_second()
    scene("workers")
    refresh(1)
    v=report("failed")
    assert not v["detail"]["open"] and not v["rows"] and v["alerts"]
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
