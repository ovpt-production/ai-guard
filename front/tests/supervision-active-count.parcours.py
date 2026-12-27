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
function Form({refresh=0,lang,missing=false}){
 const {setLocale,toggleLocale}=useI18n();
 useEffect(()=>setLocale(lang),[lang,setLocale]);
 const api=React.useMemo(()=>{
   window.queues=[];
   window.queries=[];
   const read=source=>async(cursor,signal,limit)=>{
    receipts.push([source,cursor,limit]);
    if(!cursor)return sample(source,null);
    const call=Promise.withResolvers();queues.push({...call,source,cursor,signal});
    return call.promise;
   };
   return {workers:read("workers"),resources:read("resources"),brokers:read("brokers")};
 },[]);
 return <ToastProvider><button id="outside" onClick={toggleLocale}>Lang</button>
    <SupervisionView api={api} context={ctx}
       initialTarget={missing?{kind:"worker",id:pages.workers[1].items[0].worker_id}:undefined} refreshSignal={refresh} onSearchChange={v=>queries.push(v)}/>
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

    # The page clock is installed once by the offline launcher.
    page.clock.fast_forward(750)
    show()
    page.clock.pause_at(page.evaluate("()=>new Date(Date.now()+30000).toISOString()"))
    issues=[]
    def check(value,why):
        if not value:issues.append(why)
    def turns():
        page.evaluate("""async()=>{
           for(let i=0;i<4;i++)await new Promise(done=>{
             const ch=new MessageChannel();
             ch.port1.onmessage=()=>{ch.port1.close();ch.port2.close();done()};
             ch.port2.postMessage(null);
           })
        }""")
    def tick(n):
        turns()
        page.clock.run_for(n)
        turns()
    def input(value):
        page.get_by_test_id("supervision-search-input").fill(value)
        turns()
    def click(key):
        page.get_by_test_id(key).focus()
        page.keyboard.press("Enter")
        turns()
    def out(key):
        snap(key)
        extra=page.evaluate("""()=>{
          const channels=[...document.querySelectorAll('[data-testid=supervision-view] [role=status]')];
          return {now:Date.now(),changes:changes.slice(),announcements:channels.map(x=>[x.getAttribute('aria-live'),x.getAttribute('aria-atomic'),x.textContent])}
        }""")
        log[key].update(extra)
        return log[key]
    def expect(key,text,rows=None):
        v=out(key)
        if rows is not None:assert len(v["rows"])==rows
        check(v["announcements"]==[["polite","true",text]],key+" "+repr(v["announcements"]))
        return v
    page.evaluate("""()=>{
      window.changes=[];
      const root=document.querySelector('[data-testid=supervision-view]');
      const selected='[role=status]';
      const observer=new MutationObserver(entries=>{
       if(entries.some(entry=>entry.target.parentElement?.closest(selected)||entry.target.closest?.(selected)))
         changes.push([Date.now(),root.querySelector(selected)?.textContent]);
      });
      observer.observe(root,{childList:true,subtree:true,characterData:true});
    }""")
    first="2 workers affichés sur 2 chargés" if lang=="fr" else "Workers, 2 of 2 loaded"
    one="1 worker affiché sur 2 chargés" if lang=="fr" else "Workers, 1 of 2 loaded"
    all4="4 workers affichés sur 4 chargés" if lang=="fr" else "Workers, 4 of 4 loaded"
    none="0 worker affiché sur 4 chargés" if lang=="fr" else "Workers, 0 of 4 loaded"
    tick(10)
    a=expect("initial",first,2)
    assert not a["changes"]
    input("xylo")
    tick(310)
    expect("typing",first,0)
    input("#1")
    tick(499)
    b=expect("last-key",first,1)
    check(b["changes"]==[],"premature")
    tick(1)
    v=expect("ready",one,1)
    check(v["changes"]==[[v["now"],one]],"single write at 500")
    input("#2")
    tick(499)
    expect("again-pending",one,1)
    tick(1)
    start=expect("again-clear","",1)
    tick(99)
    expect("again-gap","",1)
    tick(1)
    v=expect("again",one,1)
    check(v["changes"]==[[b["now"]+1,one],[start["now"],""],[start["now"]+100,one]],"repeat at 100")
    input("")
    tick(500)
    v=expect("reset",first,2)
    page.evaluate("()=>update({refresh:1})")
    tick(900)
    v2=expect("same",first,2)
    check(v["changes"]==v2["changes"],"unchanged refresh repeated")
    click("supervision-more-workers")
    page.evaluate("()=>finish(0,'ok')")
    tick(10)
    v=expect("more",all4,4)
    check(v["changes"][-1:]==[[v["now"]-10,all4]] or (len(v["changes"])==5 and v["changes"][-1][1]==all4),"changed count missing")
    input("xylophone")
    tick(500)
    expect("empty",none,0)
    click("supervision-tab-resources")
    text="0 ressource affichée sur 0 chargée" if lang=="fr" else "Resources, 0 of 0 loaded"
    tick(500)
    v=expect("resources",text,0)
    assert v["active"]=="supervision-tab-resources" and v["more"]==[["supervision-more-resources","false"]],v
    click("supervision-more-resources")
    page.evaluate("()=>finish(1,'ok')")
    tick(10)
    expect("unchanged-clear","",0)
    tick(105)
    w=expect("unchanged-page",text,0)
    check(len(w["changes"])==len(v["changes"])+2,"empty turn did not repeat")
    assert len(w["calls"])==8
    page.clock.resume()
    show()
    page.clock.pause_at(page.evaluate("()=>new Date(Date.now()+30000).toISOString()"))
    page.evaluate("()=>window.changes=[]")
    tick(10)
    expect("localized-initial",first,2)
    input("#1")
    tick(275)
    page.locator("#outside").focus()
    page.keyboard.press("Enter")
    tick(224)
    v=expect("localized-before",first,1)
    assert v["locale"]!=lang
    tick(1)
    v=expect("localized","Workers, 1 of 2 loaded" if lang=="fr" else "1 worker affiché sur 2 chargés",1)
    input("#2")
    tick(500)
    expect("again-interrupt","",1)
    input("xylophone")
    tick(499)
    expect("repeat-canceled","",0)
    tick(1)
    v=expect("repeat-done","Workers, 0 of 2 loaded" if lang=="fr" else "0 worker affiché sur 2 chargés",0)
    page.clock.resume()
    page.evaluate("lang=>draw({lang,missing:true})",lang)
    paint(page)
    paint(page)
    page.clock.pause_at(page.evaluate("()=>new Date(Date.now()+30000).toISOString()"))
    tick(10)
    missing="L’élément choisi est hors de la liste chargée." if lang=="fr" else "The selected item is not in the loaded list."
    visible=page.get_by_test_id("supervision-view").locator("p").filter(has_text=missing)
    assert visible.count()==1 and visible.is_visible()
    expect("target-absent",missing,2)
    input("#1")
    tick(499)
    expect("target-wait",missing,1)
    tick(1)
    expect("target-count",one,1)
    assert visible.count()==1 and visible.is_visible()
    page.clock.resume()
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
            page.clock.install(time="2026-02-18T08:01:00Z")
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
