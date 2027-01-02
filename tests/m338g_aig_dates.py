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


class ApprovalDates(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        native(cls,[
            ("src/api/human/m321_suite.rs",[(1511,1630)],{
                1510:"fn order(all_items:&mut Vec<Row>){",
                1631:"}",
            })
        ],r"""
struct Row { id:usize, priority:String, created_at:String, expires_at:Option<String> }
include!("src/api/human/m321_suite.rs");
fn main(){
    let args:Vec<_>=std::env::args().skip(1).collect();
    let mut rows:Vec<_>=args.chunks_exact(3).enumerate().map(|(id,r)|Row{
        id,priority:r[0].to_owned(),created_at:r[1].to_owned(),
        expires_at:(!r[2].is_empty()).then(|| r[2].to_owned())
    }).collect();
    order(&mut rows);
    for row in rows {println!("{}",row.id);}
}
""")

    def order(self,*rows):
        return [int(n) for n in self.invoke(*(s for row in rows for s in row)).splitlines()]

    def by_expiry(self,*dates):
        return self.order(*[("normal","2027-01-01T10:00:00Z",v) for v in dates])

    def by_creation(self,*dates):
        return self.order(*[("normal",v,"") for v in dates])

    def test_b019_mixed_offsets_for_expiry_and_creation(self):
        early,late="2027-01-01T12:00:00+02:00","2027-01-01T11:00:00Z"
        self.assertEqual(self.by_expiry("2027-01-01T10:00:00.000Z",late),[0,1])
        self.assertEqual(self.by_expiry(early,late),[0,1])
        self.assertEqual(self.by_expiry(late,early),[1,0])
        self.assertEqual(self.by_creation(early,late),[1,0])

    def test_priority_then_deadline_then_newest_creation(self):
        a,b="2028-02-29T23:59:59Z","2028-03-01T00:00:00Z"
        self.assertEqual(self.order(("low",a,a),("normal",a,b),("high",a,""),
                                    ("normal",a,a),("normal",b,a)),[2,4,3,1,0])

    def test_equal_instants_with_different_offsets_keep_the_initial_order(self):
        dates=("2028-03-01T00:00:00.120Z","2028-02-29T19:00:00.12-05:00",
               "2028-03-01t00:00:00.120000000z","2028-03-01T13:45:00.12+13:45")
        self.assertEqual(self.by_expiry(*dates),list(range(4)))
        self.assertEqual(self.by_creation(*dates),list(range(4)))

    def test_subsecond_values_are_compared_at_nanosecond_resolution(self):
        prefix="2027-01-02T00:00:00."
        dates=[prefix+s+"Z" for s in ("000000010","000000001","000001","5","01","999999999")]
        self.assertEqual(self.by_expiry(*dates),[1,0,2,4,3,5])
        self.assertEqual(self.by_creation(*dates),[5,3,4,2,0,1])

    def test_missing_and_invalid_expiry_follow_a_real_deadline(self):
        valid="2028-03-01T00:00:00Z"
        for bad in ("", "unknown", "2027-13-01T00:00:00Z","2027-02-32T00:00:00Z",
                    "2027-02-01T25:00:00Z","2027-02-01T00:00:00+25:00","2027-02-01T00:00:00.Z"):
            self.assertEqual(self.by_expiry(bad,valid),[1,0],bad)
            self.assertEqual(self.by_expiry(valid,bad),[0,1],bad)

    def test_m338_aig_g_aig_001_an_impossible_february_deadline_cannot_outrank_a_real_deadline(self):
        actual="2027-03-02T00:00:00Z"
        leap="2028-02-29T12:00:00Z"
        self.assertEqual(self.by_expiry(leap,"2028-03-01T00:00:00Z"),[0,1])
        bad="2027-02-29T12:00:00Z"
        self.assertEqual(self.by_expiry(bad,actual),[1,0],bad)

    def test_m338_aig_g_aig_002_unknown_creation_is_not_the_most_recent(self):
        earlier="2027-01-01T00:00:00Z"
        latest="2027-02-01T00:00:00Z"
        self.assertEqual(self.by_creation(earlier,latest),[1,0])
        self.assertEqual(self.by_creation(earlier,"unknown",latest),[2,0,1])


if __name__=="__main__":
    unittest.main()
