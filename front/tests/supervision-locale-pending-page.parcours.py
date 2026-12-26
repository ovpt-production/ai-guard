"""Offline browser test for a local React form, no service."""
import json
import os
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright

PAGE = '<!doctype html><meta charset="utf-8"><main></main>'
BUNDLE = r"""const {buildSync}=require("esbuild");
const actualClock = Date.now;
Date.now = () => Date.parse("2026-02-18T08:01:00.000Z");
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
     if(source===(window.holdSource||"workers") && window.delayed){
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
 if(mode==="object")q.reject({}); else if(mode==="ok")q.resolve(sample(q.source,q.cursor));
 else q.reject(new Error(mode==="empty"?" ":mode));
};
const root=createRoot(document.querySelector("main"));
let props,revision=0;
function render(){flushSync(()=>root.render(<I18nProvider key={revision} initialLocale={props.lang}><Form {...props}/></I18nProvider>))}
window.draw=x=>{props=x;revision++;window.receipts=[];render()};
window.update=x=>{props={...props,...x};render()};
`;
Date.now=actualClock;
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
    other="fr" if lang=="en" else "en"
    def check(value,why):
        if not value:issues.append(why)
    for source in ["workers","resources"]:
        for mode in ["same","translate","twice","explicit","empty","service"]:
            show()
            select(source)
            search("docker")
            more(source,True)
            tag=source+"-"+mode
            snap(tag+"-pending")
            assert log[tag+"-pending"]["pending"]==[[source,source+"-2",False]]
            if mode=="explicit":
                refresh(1)
            elif mode!="same":
                switch()
                if mode=="twice":switch()
            snap(tag+"-before")
            finish(0,"empty" if mode=="empty" else "Lecture différée" if mode=="service" else "ok")
            snap(tag+"-after")
            view=log[tag+"-after"]
            assert view["locale"]==(lang if mode in ["same","explicit","twice"]else other)
            assert view["query"]=="docker" and view["active"]=="supervision-tab-"+source
            before=log[tag+"-before"]
            check(view["pending"][0][2]==(mode=="explicit"),tag+" cancellation")
            check(len(view["calls"])==(7 if mode=="explicit"else 4),tag+" reads")
            if mode in ["empty","service"]:
                expected="Lecture différée" if mode=="service"else "Indisponible" if other=="fr"else "Unavailable"
                check(view["alerts"]==[expected],tag+" feedback")
                assert view["more"]==[["supervision-more-"+source,"false"]]
                more(source)
                finish(1,"ok")
                snap(tag+"-retry")
                view=log[tag+"-retry"]
                check(not view["alerts"] and not view["more"],tag+" retry")
            else:
                check(bool(view["more"])==(mode=="explicit"),tag+" continuation")
            if source=="workers":
                check(len(view["rows"])==(2 if mode=="explicit" else 4),tag+" rows")
    for mode in ["ok","empty","Lecture différée"]:
        page.evaluate("()=>window.delayed=true")
        show()
        name="initial-"+mode
        snap(name+"-before")
        assert log[name+"-before"]["pending"]==[["workers",None,False]]
        switch()
        snap(name+"-during")
        finish(0,mode)
        snap(name+"-after")
        v=log[name+"-after"]
        check(v["locale"]==other,name+" translation")
        check(v["pending"]==[["workers",None,False]] and len(v["calls"])==3,name+" duplicate or aborted")
        if mode=="ok":check(len(v["rows"])==2 and not v["alerts"],name+" accepted page")
        else:
            text="Lecture différée" if mode!="empty" else "Indisponible" if other=="fr" else "Unavailable"
            check(len(v["alerts"])==1 and text in v["alerts"][0],name+" message")
        for pending in range(1,len(v["pending"])):finish(pending,"ok")
        page.evaluate("()=>window.delayed=false")
    other="fr" if lang=="en" else "en"
    word={"fr":"Indisponible","en":"Unavailable"}
    def hold(source=None):
        page.evaluate("o=>{window.holdSource=o;window.delayed=!!o}",source)
    def readback(tag):
        snap(tag)
        rec=log[tag]
        detail=page.evaluate("""()=>{
          const banner=document.querySelector('[data-testid=supervision-view] [role=alert]');
          const text=banner?.querySelector("span");
          return {message:text?.textContent||banner?.textContent||null,
            retry:banner?.querySelector('button')?.innerText||null,
            currentPanel:document.querySelector('[role=tabpanel][data-state=active]')?.innerText||null}
        }""")
        rec.update(detail)
        return rec
    def feedback(tag,want,calls):
        v=readback(tag)
        check(v["message"]==want,tag+" expected "+repr(want)+" got "+repr(v["message"]))
        check(len(v["calls"])==calls,tag+" duplicate")
        return v
    for source in ["workers","brokers","resources"]:
        tag="first-"+source
        hold(source)
        show()
        finish(0,"empty")
        v=feedback(tag+"-published",word[lang],3)
        assert v["locale"]==lang
        switch()
        v=feedback(tag+"-translated",word[other],3)
        assert v["locale"]==other
        if len(v["calls"])!=3:continue
        switch()
        v=feedback(tag+"-back",word[lang],3)
        page.get_by_role("alert").get_by_role("button").click()
        paint(page)
        v=feedback(tag+"-retry",None,6)
        assert len(v["pending"])==2 and v["pending"][-1][2]==False
        switch()
        finish(1,"object")
        v=feedback(tag+"-object",word[other],6)
        switch()
        v=feedback(tag+"-object-back",word[lang],6)
        refresh(1)
        finish(2,word[lang])
        v=feedback(tag+"-same-text",word[lang],9)
        switch()
        v=feedback(tag+"-real",word[lang],9)
        assert v["locale"]==other
        refresh(2)
        finish(3,"ok")
        v=feedback(tag+"-clean",None,12)
        assert not v["alerts"] and len(v["rows"])==2
    hold()
    for source in ["workers","resources"]:
        tag="next-"+source
        show()
        select(source)
        more(source)
        finish(0,"empty")
        feedback(tag+"-published",word[lang],4)
        switch()
        v=feedback(tag+"-translated",word[other],4)
        if len(v["calls"])!=4:continue
        switch()
        feedback(tag+"-back",word[lang],4)
        more(source)
        v=feedback(tag+"-retry",None,5)
        switch()
        finish(1,"object")
        feedback(tag+"-pending-change",word[other],5)
        switch()
        feedback(tag+"-pending-back",word[lang],5)
        more(source)
        finish(2,word[lang])
        feedback(tag+"-same-text",word[lang],6)
        switch()
        v=feedback(tag+"-real",word[lang],6)
        assert v["locale"]==other
        more(source)
        finish(3,"ok")
        v=feedback(tag+"-clean",None,7)
        assert not v["alerts"] and not v["more"]
        if source=="workers":assert len(v["rows"])==4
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
