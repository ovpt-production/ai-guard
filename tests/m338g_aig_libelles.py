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


class Labels(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        native(cls,[
            ("src/build_identity.rs",[(151,156),(181,220),(386,485)],{}),
            ("src/aifm/persistent_workspaces.rs",[(1126,1130),(1146,1149)],{}),
            ("src/audit/human/guard_telemetry.rs",[(461,481),(1307,1312)],{
                1306:"fn display(requester_raw: Option<String>) -> String {",
                1313:"requester_display_name }",
            })
        ],r"""
// Input UUIDs are already formatted as 32 lowercase hexadecimal digits.
#[derive(Clone,Copy)] struct Uuid(u128);
impl Uuid {fn simple(self)->String {format!("{:032x}",self.0)}}
include!("src/build_identity.rs");
include!("src/aifm/persistent_workspaces.rs");
include!("src/audit/human/guard_telemetry.rs");
fn main(){
    let args:Vec<_>=std::env::args().skip(1).collect();
    match args[0].as_str() {
        "version"=>{let out=resolve_product_version_from(Some(&args[1]),None,"4.5.6",None);
                    println!("{} {}",out.version,out.release);}
        "work"=>{let w=Uuid(u128::from_str_radix(&args[1],16).unwrap());
                 println!("{} {}",workspace_volume_name(Uuid(1),w),workspace_workload_name(w));}
        "column"=>println!("{}",display(args.get(1).cloned())),
        _=>panic!("unsupported check"),
    }
}
""")

    def version(self,v):
        return self.invoke("version",v).split()

    def labels(self,w):
        return self.invoke("work",w.replace("-","")).split()

    def column(self,**labels):
        # Only the display expression is taken from the product statement.
        body=source("src/audit/human/guard_telemetry.rs").splitlines()
        expression="\n".join(body[1247:1256])
        with sqlite3.connect(":memory:") as db:
            sql="SELECT "+expression+" FROM (SELECT ? AS payload) e"
            selected=db.execute(sql,(json.dumps({"data":labels}),)).fetchone()[0]
        db.close()
        return self.invoke("column",*(() if selected is None else (selected,)))

    def test_rd010_long_release_labels_survive_a_round_trip(self):
        for size in (63,64):
            base="1.2.3+"+"b"*(size-6)
            out,release=self.version(base)
            self.assertEqual((out,release),(base,"v"+base))
            self.assertEqual(self.version(release),[base,release])

    def test_calendars_and_semantic_versions_keep_valid_values(self):
        for value in ("28.02.29.1","00.02.29.1","27.12.31.0","1.2.3-rc.7+build.44","0.0.0"):
            self.assertEqual(self.version(value),[value,"v"+value])
            self.assertEqual(self.version("v"+value),[value,"v"+value])

    def test_illegal_dates_and_a_sixty_five_byte_version_keep_the_packaged_choice(self):
        for bad in ("","27.02.29.0","29.13.02.1","27.04.31.1","1.02.3","1.0.0-01","1.2.3+"+"b"*59):
            self.assertEqual(self.version(bad),["4.5.6","v4.5.6"])

    def test_r012_workspace_numbers_sharing_eight_digits_have_different_volume_and_workload_labels(self):
        a,b="12345678-1000-4000-8000-000000000001","12345678-2000-4000-8000-000000000002"
        v1,w1=self.labels(a)
        v2,w2=self.labels(b)
        self.assertNotEqual(v1,v2)
        self.assertNotEqual(w1,w2)
        self.assertEqual(self.labels(a),[v1,w1])

    def test_m338_aig_g_aig_003_workspace_numbers_sharing_twelve_digits_need_distinct_workload_labels(self):
        a,b="12345678-1000-4000-8000-000000000001","12345678-1000-4100-8000-000000000002"
        v1,w1=self.labels(a)
        v2,w2=self.labels(b)
        self.assertNotEqual(v1,v2)
        self.assertNotEqual(w1,w2)

    def test_r020_two_offices_in_the_same_workspace_category_have_different_display_labels(self):
        self.assertEqual(self.column(requester_display_name=" Bureau Nord "),"Bureau Nord")
        self.assertEqual(self.column(actor_display_name="Bureau Sud"),"Bureau Sud")
        self.assertEqual(self.column(persistent_workspace_owner="Bureau Est"),"Bureau Est")
        self.assertEqual(self.column(),"Unknown requester")

    def test_display_labels_are_bounded_by_utf16_units_without_cutting_a_surrogate_pair(self):
        self.assertEqual(self.column(requester_display_name="é"*158+"🚀fin"),"é"*158+"🚀")
        self.assertEqual(self.column(requester_display_name="é"*159+"🚀fin"),"é"*159)

    def test_m338_aig_g_aig_004_the_first_blank_display_field_should_not_hide_a_second_valid_label(self):
        self.assertEqual(self.column(requester_display_name=None,actor_display_name="Bureau Sud"),"Bureau Sud")
        self.assertEqual(self.column(requester_display_name="  ",actor_display_name="Bureau Sud"),"Bureau Sud")


if __name__=="__main__":
    unittest.main()
