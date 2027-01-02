"""M338 G, AI-Guard. Local unittest of isolated product expressions, no service.

Run from repository root with Python 3.12+ and rustc 1.99 on PATH (or RUSTC).
Set TMPDIR to a disposable directory. An optional M338G_REPORT directory
collects LLVM profiles of the projected code. No source file is modified.
"""
import json
import os
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def source(name):
    return (ROOT / name).read_text(encoding="utf-8")


def native(case, modules, driver):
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


class Lists(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        file="src/audit/human/m321_suite.rs"
        native(cls,[
            (file,[(604,606),(655,658),(698,699),(715,722)],{
                599:"fn pending(rows:Vec<String>,resolved:std::collections::BTreeMap<String,bool>)->Vec<String>{",
                600:"let mut items=Vec::new();",
                601:"for req_id in rows {",
                607:"items.push(req_id);",
                659:"items}",
                697:"fn find(rows:Vec<StoredProvisionedWorkspaceReceiptV1>, idempotency_key:&str,slug:&str)->Result<Option<StoredProvisionedWorkspaceReceiptV1>,()>{",
                700:"let stored=row;",
                723:"}",
            })
        ],r"""
struct StoredProvisionedWorkspaceReceiptV1{id:String,idempotency_key:String,slug:String}
include!("src/audit/human/m321_suite.rs");
fn main(){
    let lines=std::io::stdin().lines().map(|x|x.unwrap());
    let args:Vec<String>=std::env::args().skip(1).collect();
    if args[0]=="queue" {
        let mut rows=Vec::new();
        let mut done=std::collections::BTreeMap::new();
        for row in lines {
            let (id,kind)=row.split_once(' ').unwrap();
            rows.push(id.to_owned());
            if kind=="closed"{done.insert(id.to_owned(),true);}
        }
        for item in pending(rows,done){ println!("{}",item); }
    } else {
        let mut rows=Vec::new();
        for row in lines {
            let p:Vec<&str>=row.split_whitespace().collect();
            rows.push(StoredProvisionedWorkspaceReceiptV1{id:p[0].into(),idempotency_key:p[1].into(),slug:p[2].into()});
        }
        if let Some(item)=find(rows,&args[1],&args[2]).unwrap(){ println!("{}",item.id); }
    }
}
""")
        lines=source(file).splitlines()
        cls.queries={i:lines[i-1].strip().rstrip(",").strip('"') for i in [292,565,689]}
        assert all(q.startswith("SELECT ") for q in cls.queries.values())

    def setUp(self):
        self.db=sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, id,received_at,payload,kind,hash)")

    def add(self,n,kind="task",**meta):
        self.db.execute("INSERT INTO events VALUES(?,?,?,?,?,?)",
                        (n,"event-"+str(n),"2027-01-02",json.dumps(meta),kind,""))

    def page(self,number=565,kind="task"):
        return list(self.db.execute(self.queries[number],(kind,)))

    def find(self,key,slug):
        lines=[]
        for event,_,raw in self.page(689,"receipt"):
            fields=json.loads(raw)
            lines.append(" ".join((event,fields["key"],fields["slug"])))
        return self.invoke("receipt",key,slug,data="\n".join(lines))

    def pending(self):
        lines=[" ".join((event,json.loads(raw)["state"])) for event,raw,_ in self.page()]
        return self.invoke("queue",data="\n".join(lines)).splitlines()

    def test_027_original_receipt_has_priority_over_a_more_recent_matching_slug(self):
        self.add(1,"receipt",key="first",slug="archive")
        for i in range(2,502):
            self.add(i,"receipt",key="job-"+str(i),slug="archive")
        self.assertEqual(self.find("first","archive"),"event-1")
        self.assertEqual(self.find("missing","archive"),"event-501")
        self.assertEqual(self.find("missing","absent"),"")

    def test_027_an_older_reference_is_recovered_across_multiple_pages(self):
        for i in range(1,1510):
            self.add(i,"receipt",key="job-"+str(i),slug="file-"+str(i))
        for i in (1,499,500,501,1001,1509):
            self.assertEqual(self.find("job-"+str(i),"none"),"event-"+str(i))

    def test_r006_one_outstanding_request_survives_two_hundred_later_completions(self):
        self.add(1,state="pending")
        for i in range(2,201):
            self.add(i,state="closed")
        self.assertEqual(self.pending(),["event-1"])
        self.add(201,state="closed")
        self.assertEqual(self.pending(),["event-1"])

    def test_c001_recent_and_pending_statements_do_not_discard_old_rows_before_filtering(self):
        for i in range(1,602):
            self.add(i,state="pending")
        for line in (292,565):
            self.assertEqual([x[0]for x in self.page(line)],["event-"+str(i)for i in range(601,0,-1)])

    def test_list_limit_keeps_the_two_hundred_latest_outstanding_requests(self):
        for i in range(1,1605):
            self.add(i,state="pending" if i%4==0 else "closed")
        self.assertEqual(self.pending(),["event-"+str(i)for i in range(1604,804,-4)])

    def test_empty_and_fully_completed_lists_do_not_invent_entries(self):
        self.assertEqual(self.pending(),[])
        self.add(1,state="closed")
        self.add(2,"other",state="pending")
        self.assertEqual(self.pending(),[])


if __name__=="__main__":
    unittest.main()
