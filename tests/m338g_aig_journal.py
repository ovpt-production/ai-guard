"""M338 G, AI-Guard. Local unittest of isolated product expressions, no service.

Run from repository root with Python 3.12+ and rustc 1.99 on PATH (or RUSTC).
Set TMPDIR to a disposable directory. An optional M338G_REPORT directory
collects LLVM profiles of the projected code. No source file is modified.
"""
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def source(name):
    return (ROOT / name).read_text(encoding="utf-8")


def native(case, modules, driver, libs=()):
    """Project exact selected lines into a temporary crate, keeping coordinates."""
    report = os.environ.get("M338G_REPORT")
    if report:
        work = Path(report) / Path(__file__).stem
        work.mkdir(parents=True, exist_ok=False)
    else:
        tmp = tempfile.TemporaryDirectory(prefix="m338g-aig-")
        case.addClassCleanup(tmp.cleanup)
        work = Path(tmp.name)
    portions = {}
    for filename, spans, layout in modules:
        raw = source(filename).splitlines(keepends=True)
        slots = ["\n"] * len(raw)
        for start, end in spans:
            assert 0 < start <= end <= len(raw)
            slots[start-1:end] = raw[start-1:end]
        for n, line in layout.items():
            assert not any(a <= n <= b for a,b in spans) and "\n" not in line
            slots[n-1] = line + "\n"
        dst = work / filename
        dst.parent.mkdir(exist_ok=True, parents=True)
        dst.write_text("".join(slots), encoding="utf-8")
        portions[filename] = spans
    (work / "intervals.json").write_text(json.dumps(portions))
    (work / "probe.rs").write_text(driver, encoding="utf-8")
    binary = work / "probe"
    env = dict(os.environ, CLANG_MODULE_CACHE_PATH=str(work/"clang"))
    args = [os.environ.get("RUSTC","rustc"), "--edition=2024", "-Awarnings", "probe.rs", "-o", str(binary)]
    if libs:
        target = Path(os.environ.get("CARGO_TARGET_DIR",ROOT/"target"))
        deps = Path(os.environ.get("M338_DEPS",target/"debug/deps")).resolve()
        args.extend(["-L", "dependency=" + str(deps)])
        for lib in libs:
            built = list(deps.glob("lib"+lib+"-*.rlib"))
            manual = os.environ.get("M338_LIB_" + lib.upper())
            if manual:
                dependency = Path(manual).resolve()
                assert dependency in built
            elif built:
                dependency = max(built, key=lambda p: p.stat().st_mtime_ns)
            else:
                raise RuntimeError(f"Set M338_DEPS to a directory with a compiled {lib} library")
            args.extend(["--extern", lib+"="+str(dependency)])
    if report:
        env["RUSTC_BOOTSTRAP"] = "1"  # opt-in branch instrumentation, as in the F bench
        args.extend(["-C", "instrument-coverage", "-Zcoverage-options=branch"])
    subprocess.run(args,cwd=work,env=env,check=True,timeout=60)
    if report:
        env["LLVM_PROFILE_FILE"] = str(work / "case-%p.profraw")

    def invoke(*args, data=None):
        out=subprocess.run([binary,*map(str,args)],input=data,text=True,env=env,
                           stdout=subprocess.PIPE,timeout=15,check=True)
        return out.stdout.strip()
    case.invoke=staticmethod(invoke)


class Journal(unittest.TestCase):
    """Use M338_DEPS with one chrono 0.4.45 and one serde_json 1.0.157 rlib."""
    @classmethod
    def setUpClass(cls):
        native(cls,[
            ("src/model.rs",[(21,35)],{20:"#[derive(Clone)]"}),
            ("src/audit/human.rs",[(810,854)],{
                809:"fn project(event:Event,received_at:String,resource:Resource,actor_display_name:Option<String>,resource_display_name:Option<String>)->HumanEventItemV1{",
                855:"item}",
            }),
            ("src/api/human.rs",[(3280,3415)],{}),
        ],r"""
use serde_json::Value;
mod model {include!("src/model.rs");}
struct QueryKey { search_q:Option<String>,trace:Option<String>,ws:Option<String>,
    decision:Option<String>,from_ts:Option<String>,to_ts:Option<String> }
struct Resource {resource_id:String}
struct Label {outcome:model::Outcome}
struct Event {id:String,timestamp:String,kind:String,source:String,provenance:(),coverage:(),
    trace_id:Option<String>,decision:Option<Label>,data:Value}
struct HumanEventMetadataV1 {id:String,timestamp:String,received_at:String,kind:String,
    source:String,provenance:(),coverage:(),resource:Resource,actor_display_name:Option<String>,
    resource_display_name:Option<String>,data_workspace_id:Option<String>,data_workspace_slug:Option<String>,
    decision:Option<model::Outcome>,trace_id:Option<String>,reason:Option<String>,host:Option<String>}
struct HumanEventItemV1 {metadata:HumanEventMetadataV1,content:Option<Value>}
fn safe_source(s:&str)->String{s.to_owned()}
include!("src/audit/human.rs");
include!("src/api/human.rs");
fn value(v:&Value,key:&str)->Option<String>{v[key].as_str().map(str::to_owned)}
fn main(){
    let req:Value=serde_json::from_reader(std::io::stdin()).unwrap();
    let q=&req["filter"];
    let key=QueryKey{search_q:value(q,"q"),trace:value(q,"trace"),ws:value(q,"ws"),
        from_ts:value(q,"start"),to_ts:value(q,"end"),decision:None};
    let mut items:Vec<_>=req["rows"].as_array().unwrap().iter().map(|r|{
        let event=Event{id:r["id"].as_str().unwrap().into(),timestamp:String::new(),
            kind:"edition".into(),source:"bureau".into(),provenance:(),coverage:(),
            trace_id:value(r,"trace"),decision:None,data:r["data"].clone()};
        let resource=Resource{resource_id:r["resource"].as_str().unwrap().to_owned()};
        project(event,r["at"].as_str().unwrap().into(),resource,value(r,"office"),value(r,"label"))
    }).collect();
    apply_server_event_filters(&key,&mut items);
    for row in items{ println!("{}",row.metadata.id); }
}
""",libs=("chrono","serde_json"))

    def event(self,n=42,**changes):
        return dict({"id":f"note-{n}","trace":f"trace-{n}","office":"Bureau Nord",
                     "label":"Équipe-RD","at":"2027-01-02T00:00:00Z",
                     "resource":"dossier-"+str(n),
                     "data":{"data_workspace_id":f"tab-{n}","data_workspace_slug":f"batch-{n}"}},
                    **changes)

    def choose(self,*rows,**filters):
        body={"rows":rows or [self.event()],"filter":filters}
        return self.invoke(data=json.dumps(body)).splitlines()

    def test_b020_search_for_visible_office_labels(self):
        for text in ("Bureau Nord","BUREAU NORD","Nord","équipe-RD","dossier-42"):
            self.assertEqual(self.choose(q=text),["note-42"],text)
        self.assertEqual(self.choose(q="Bureau Sud"),[])

    def test_b021_lowercase_french_search_in_both_display_and_resource_fields(self):
        self.assertEqual(self.choose(q="Équipe-rd"),["note-42"])
        self.assertEqual(self.choose(q="équipe-rd"),["note-42"])
        self.assertEqual(self.choose(self.event(label=None,resource="Équipe-RD"),q="équipe-rd"),["note-42"])

    def test_rd016_trace_and_event_ids_return_the_same_row(self):
        for text in ("trace-42","TRACE-42","note-42","NOTE-42"):
            self.assertEqual(self.choose(trace=text),["note-42"])
        self.assertEqual(self.choose(self.event(trace=None),trace="trace-42"),[])

    def test_rd017_workspace_search_ignores_a_session_id_containing_the_query(self):
        a=self.event(11,data={"data_workspace_slug":"acde"})
        b=self.event(12,resource="aeddacde-3f47-4f69-be51-69e201ae9e33")
        self.assertEqual(self.choose(a,b,ws="acde"),["note-11"])
        self.assertEqual(self.choose(a,b,ws="TAB-12"),["note-12"])

    def test_conjunction_and_mixed_offsets_across_both_time_limits(self):
        times=["2027-01-01T23:59:59.999999999Z","2027-01-02T01:00:00+01:00",
               "2027-01-02T00:00:00.000000001Z","2027-01-02T00:00:00.000000002Z"]
        rows=[self.event(i,at=t) for i,t in enumerate(times)]
        span={"start":"2027-01-02T00:00:00Z","end":"2027-01-02T00:00:00.000000001Z"}
        self.assertEqual(self.choose(*rows,**span),["note-1","note-2"])
        self.assertEqual(self.choose(*rows,**span,q="Nord",ws="tab-1",trace="trace-1"),["note-1"])
        self.assertEqual(self.choose(*rows,**span,q="Sud",ws="tab-1",trace="trace-1"),[])

    def test_m338_aig_g_aig_006_resource_alone_should_not_match_the_trace_or_event_id_filter(self):
        fr=json.loads(source("front/src/i18n/locales/fr.json"))
        en=json.loads(source("front/src/i18n/locales/en.json"))
        self.assertRegex(fr["m321.journal.tracePlaceholder"],"trace / événement")
        self.assertRegex(en["m321.journal.tracePlaceholder"],"Trace / event ID")
        first=self.event(42)
        second=self.event(43,resource="trace-42")
        self.assertEqual(self.choose(first,second,trace="trace-42"),["note-42"])

    def test_m338_aig_g_aig_007_an_unreadable_receipt_date_cannot_be_placed_inside_a_closed_interval(self):
        self.assertEqual(self.choose(self.event(),self.event(43,at="unknown"),
                        start="2027-01-01T10:00:00Z",end="2027-01-03T10:00:00Z"),["note-42"])

    def test_m338_aig_g_aig_008_canonically_equivalent_french_labels_should_find_the_same_rows(self):
        import unicodedata
        nfc="équipe-rd"
        nfd=unicodedata.normalize("NFD",nfc)
        self.assertNotEqual(nfc,nfd)
        self.assertEqual(self.choose(q=nfc),["note-42"])
        self.assertEqual(self.choose(q=nfd),["note-42"])

    def test_m338_aig_g_aig_009_metadata_search_promises_reason_and_host_but_omits_them(self):
        fr=json.loads(source("front/src/i18n/locales/fr.json"))
        self.assertIn("motif, hôte",fr["m321.journal.serverSearchPlaceholder"])
        row=self.event(data={"reason":"publication-reportée","host":"bureau-nord.invalid"})
        self.assertEqual(self.choose(row,q="Nord"),["note-42"])
        observed=[self.choose(row,q=text)for text in ("publication-reportée","bureau-nord.invalid")]
        self.assertEqual(observed,[["note-42"],["note-42"]])


if __name__=="__main__":
    unittest.main()
