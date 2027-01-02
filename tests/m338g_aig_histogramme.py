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


class ActivityWindow(unittest.TestCase):
    """Use M338_DEPS with one chrono 0.4.45 and one serde_json 1.0.157 rlib."""
    @classmethod
    def setUpClass(cls):
        file="src/audit/human/guard_telemetry.rs"
        native(cls,[
            (file,[(20,20),(25,25),(29,29),(424,431),(636,669),(913,915),
                   (926,926),(929,940),(967,975),(1010,1012)],{
                635:"fn count(window:TrendWindow,evaluated_at:DateTime<Utc>,samples:Vec<(String,String)>){",
                917:"let mut recent_blocks:Vec<DateTime<Utc>>=Vec::new();",
                927:"for (received_at,category) in samples {",
                966:"let outcome=&category;",
                976:"recent_blocks.push(ts);",
                1013:'println!("{} {} {} {} {} {}",window_start_ms,window_end_ms,egress_blocked,egress_allowed,recent_blocks.len(),u32::from(egress_decisions_truncated));',
                1014:'for item in accs {println!("{}",item.egress_blocked);}',
                1015:"}",
            })
        ],r"""
enum TrendWindow {Hour,SixHours,Day,Week}
include!("src/audit/human/guard_telemetry.rs");
fn main(){
    let mut args=std::env::args().skip(1);
    let at=DateTime::parse_from_rfc3339(&args.next().unwrap()).unwrap().with_timezone(&Utc);
    let window=match args.next().unwrap().as_str(){
        "1"=>TrendWindow::Hour,"6"=>TrendWindow::SixHours,
        "24"=>TrendWindow::Day,"168"=>TrendWindow::Week,_=>unreachable!()};
    let samples:Vec<(String,String)>=serde_json::from_reader(std::io::stdin()).unwrap();
    count(window,at,samples);
}
""",libs=("chrono","serde_json"))
        sql=source(file).splitlines()[919:923]
        cls.select="\n".join(sql).strip().rstrip(",").strip('"')
        assert cls.select.startswith("SELECT received_at, payload")

    def count(self,rows,end="2027-01-01T12:00:00Z",hours=1):
        conn=sqlite3.connect(":memory:")
        try:
            conn.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, received_at TEXT, payload TEXT, kind TEXT)")
            conn.executemany("INSERT INTO events(received_at,payload,kind) VALUES(?,?,'sample')",rows)
            selected=conn.execute(self.select,("sample",)).fetchall()
        finally:
            conn.close()
        values=list(map(int,self.invoke(end,hours,data=json.dumps(selected)).split()))
        start,finish,chart_count,other_count,recent,truncated=values[:6]
        bars=values[6:]
        self.assertEqual(sum(bars),chart_count)
        self.assertEqual(finish-start,hours*3600000)
        return chart_count,other_count,recent,truncated,bars,start,finish

    def test_r017_window_ends_before_the_exact_upper_bound(self):
        actual=self.count([("2027-01-01T11:59:59.999Z","deny"),("2027-01-01T12:00:00Z","deny"),
                           ("2027-01-01T12:00:00.001Z","allow")])
        self.assertEqual(actual[:4],(1,0,1,0))
        self.assertEqual(actual[4],[0]*11+[1])

    def test_r017_adjacent_milliseconds_around_the_nonintegral_lower_bound(self):
        actual=self.count([("2027-01-01T11:00:00.123Z","deny"),("2027-01-01T11:00:00.124Z","deny"),
                           ("2027-01-01T12:00:00.123Z","allow"),("2027-01-01T12:00:00.124Z","deny")],
                          end="2027-01-01T12:00:00.123456Z")
        self.assertEqual(actual[:4],(1,1,1,0))
        self.assertEqual(actual[4],[1]+[0]*11)
        self.assertEqual((actual[5]%1000,actual[6]%1000),(124,124))

    def test_r017_time_unavailable_excludes_the_sample_from_both_counts(self):
        actual=self.count([("unknown","deny"),("2027-01-01T11:59:00Z","deny")])
        self.assertEqual(actual[:4],(1,0,1,0))

    def test_adjacent_bins_assign_each_boundary_to_the_later_bin(self):
        actual=self.count([("2027-01-01T11:04:59.999999999Z","deny"),("2027-01-01T11:05:00Z","deny"),
                           ("2027-01-01T12:05:00+01:00","deny")])
        self.assertEqual(actual[4],[1,2]+[0]*10)

    def test_empty_and_populated_five_minute_to_daily_bars_over_february_29(self):
        from datetime import datetime,timezone,timedelta
        end=datetime(2028,3,1,tzinfo=timezone.utc)
        for hours,count in [(1,12),(6,12),(24,24),(168,7)]:
            first=end-timedelta(hours=hours)
            points=[(first+i*timedelta(hours=hours/count)).isoformat() for i in range(count)]
            self.assertEqual(self.count([],end.isoformat(),hours)[4],[0]*count)
            result=self.count([(t,"deny")for t in points],end.isoformat(),hours)
            self.assertEqual(result[4],[1]*count)
            self.assertEqual(result[:4],(count,0,count,0))

    def test_later_off_window_samples_do_not_consume_the_interval_cap(self):
        good=("2027-01-01T11:37:00Z","deny")
        outside=("2027-01-01T12:00:00Z","deny")
        self.assertEqual(self.count([good]+[outside]*2001)[:4],(1,0,1,0))
        self.assertEqual(self.count([good]*2000)[:4],(2000,0,25,0))
        self.assertEqual(self.count([good]*2001)[:4],(2000,0,25,1))

    def test_pre_epoch_submillisecond_timestamp_uses_the_next_representable_millisecond(self):
        result=self.count([("1969-12-31T23:59:59.999Z","deny"),("1970-01-01T00:00:00Z","deny")],
                          end="1969-12-31T23:59:59.999999999Z")
        self.assertEqual(result[:4],(1,0,1,0))
        self.assertEqual(result[5:],(-3600000,0))


if __name__=="__main__":
    unittest.main()
