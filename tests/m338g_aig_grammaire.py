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


class Grammar(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        native(cls,[
            ("src/build_identity.rs",[(151,156),(181,220),(386,485)],{}),
            ("src/api/human/m321_suite.rs",[(1511,1630)],{
                1510:"fn order(all_items:&mut Vec<Row>){",
                1631:"}",
            }),
        ],r"""
struct Row { id:usize, priority:String, created_at:String, expires_at:Option<String> }
include!("src/build_identity.rs");
include!("src/api/human/m321_suite.rs");
fn main(){
    let mode=std::env::args().nth(1).unwrap();
    let lines=std::io::stdin().lines().map(|x|x.unwrap());
    match mode.as_str(){
        "grammar"=>for s in lines {
            println!("{}{}{}{}",u8::from(valid_calver_version(&s)),u8::from(valid_version(&s)),
                     u8::from(valid_release(&s)),u8::from(normalize_candidate_version(&s).is_some()));
        },
        "revision"=>for s in lines {
            let item=resolve_product_version_from(Some("28.02.29.1"),None,"1.2.3",Some(&s));
            println!("{} {}",item.release,item.revision);
        },
        "expire"|"create"=>{
            let mut rows:Vec<_>=lines.enumerate().map(|(index,s)| Row {
                id:index,priority:"normal".into(),
                created_at:if mode=="create"{s.clone()}else{"2015-01-01T01:00:00Z".into()},
                expires_at:(mode=="expire").then_some(s)
            }).collect();
            order(&mut rows);
            for item in rows {println!("{}",item.id);}
        }
        _=>panic!("unsupported check"),
    }
}
""")

    def get(self,mode,values):
        result=self.invoke(mode,data="\n".join(values)+"\n").splitlines()
        self.assertEqual(len(result),len(values))
        return result

    def times(self,mode,*dates):
        return list(map(int,self.get(mode,dates)))

    def test_calendar_all_months_in_the_supported_two_digit_years(self):
        import calendar
        values=[]
        expected=[]
        for yy in range(100):
            for month in range(1,13):
                end=calendar.monthrange(2000+yy,month)[1]
                for day in (0,end,end+1):
                    values.append(f"{yy:02}.{month:02}.{day:02}.0")
                    expected.append("1101" if day==end else "0000")
        for label,actual,wanted in zip(values,self.get("grammar",values),expected,strict=True):
            self.assertEqual(actual,wanted,label)

    def test_calendar_width_nondigit_positions_and_invalid_revision_numbers(self):
        labels=["", "é", "1"*65, "1.01.01.0", "01.1.01.0", "01.01.1.0", "ab.01.01.0",
                "01.ab.01.0", "01.01.ab.0","01.01.01.01","01.01.01.","01.01.01.a",
                "01.01.01.1.2","01.01.01.1+meta","01.01.01.1-x..z","01.01.01.1-01"]
        self.assertEqual(self.get("grammar",labels),["0000"]*len(labels))

    def test_calendar_prereleases_can_be_published_and_normalized_again(self):
        labels=["28.02.29.1-rc.3","00.12.31.0-alpha-beta","99.11.30.11-0"]
        self.assertEqual(self.get("grammar",labels),["1101"]*len(labels))
        self.assertEqual(self.get("grammar",["v"+v for v in labels]),["0011"]*len(labels))

    def test_semantic_build_and_prerelease_rules_are_not_interchangeable(self):
        accepted=["1.2.3+0001","0.1.0-aa.1+id.0001","1.2.3-0","1.2.3-beta-1"]
        rejected=["1.2.3+","1.2.3+bad+","1.2.3+abc..xyz","1.2.3-","1.2.3-01","1.2.3-rc!",
                  ".1.2","x.1.2","1.02.3","1.2.03","1..2","1.2.","1.2.x","1.x.2","1.2.3+β"]
        self.assertEqual(self.get("grammar",accepted),["0101"]*len(accepted))
        self.assertEqual(self.get("grammar",rejected),["0000"]*len(rejected))

    def test_displayed_revision_handles_boundaries_without_changing_the_release(self):
        samples=["A"*11,"A"*12,"ABCD"*16,"F"*65,"0"*11+"z",""]
        expected=["unknown","a"*12,"abcd"*3,"unknown","unknown","unknown"]
        self.assertEqual(self.get("revision",samples),["v28.02.29.1 "+v for v in expected])

    def test_invalid_separators_and_clock_fields_do_not_precede_a_valid_expiry(self):
        samples=["2027/01-01T12:00:00Z","2027-01/01T12:00:00Z","2027-01-01#12:00:00Z",
                 "2027-01-01T12h00:00Z","2027-01-01T12:00-00Z","2027-01-01T12:60:00Z",
                 "2027-01-01T12:00:61Z","2027-01-01T12:00:00.000","2027-01-01T12:00:00+1100",
                 "2027-01-01T12:00:00+01x00","2027-01-01T12:00:00?01:00","2027-01-01T12:00:00-00:60"]
        valid="2028-01-01T12:00:00Z"
        self.assertEqual(self.times("expire",*samples,valid)[0],len(samples))
        self.assertEqual(self.times("expire",valid,*samples)[0],0)

    def test_very_long_fraction_retains_the_first_nine_digits_for_distinct_instants(self):
        dates=("2027-01-01T23:00:00.010000000999Z","2027-01-01T23:00:00.010000001Z",
               "2027-01-01T23:00:00.009999999999Z")
        self.assertEqual(self.times("expire",*dates),[2,0,1])
        self.assertEqual(self.times("create",*dates),[1,0,2])

    def test_civil_calendar_keeps_forward_order_before_and_after_the_epoch(self):
        dates=("0000-01-01T00:00:00Z","0000-03-01T00:00:00Z","0001-01-01T00:00:00Z",
               "1969-12-31T23:59:59Z","1970-01-01T00:00:00Z","2000-02-29T00:00:00Z")
        self.assertEqual(self.times("expire",*reversed(dates)),[5,4,3,2,1,0])
        self.assertEqual(self.times("create",*dates),[5,4,3,2,1,0])

    def test_m338_aig_g_aig_010_a_leap_second_must_precede_the_following_midnight(self):
        before="2016-12-31T23:59:59.999Z"
        leap="2016-12-31T23:59:60.500Z"
        midnight="2017-01-01T00:00:00.100Z"
        self.assertEqual(self.times("expire",midnight,before),[1,0])
        self.assertEqual(self.times("expire",leap,before),[1,0])
        dates=(before,leap,midnight)
        self.assertEqual((self.times("expire",*dates),self.times("create",*dates)),([0,1,2],[2,1,0]))


if __name__=="__main__":
    unittest.main()
