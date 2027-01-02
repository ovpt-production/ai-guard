"""M338 G, AI-Guard. Local unittest of isolated product expressions, no service.

Run from repository root with Python 3.12+ and rustc 1.99 on PATH (or RUSTC).
Set TMPDIR to a disposable directory. An optional M338G_REPORT directory
collects LLVM profiles of the projected code. No source file is modified.
"""
import json
import os
import re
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


class Inactivity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        native(cls,[
            ("src/aifm/service.rs",[(3666,3668)],{
                3665:"fn idle(record:Row, now:i64)->bool {true",
                3669:"}",
            })
        ],r"""
struct Row { idle_sleep_secs:u64, last_active_at:i64 }
include!("src/aifm/service.rs");
fn main(){
    let v:Vec<i64>=std::env::args().skip(1).map(|p|p.parse().unwrap()).collect();
    let row=Row{idle_sleep_secs:v[0] as u64,last_active_at:v[1]};
    println!("{}",idle(row,v[2]));
}
""")
        store=source("src/aifm/store.rs")
        statement=re.search(r'"(UPDATE persistent_workspaces SET last_active_at = \?1[^"]+)"',store)
        assert statement is not None
        cls.statement=statement[1]

    def value(self,threshold,*signals):
        db=sqlite3.connect(":memory:")
        try:
            db.execute("CREATE TABLE persistent_workspaces (workspace_id, installation_id,tenant_id,"
                       "generation,state,last_active_at INTEGER,idle_sleep_secs INTEGER)")
            db.execute("INSERT INTO persistent_workspaces VALUES(1,2,3,1,'RUNNING',100,?)",(threshold,))
            for second in signals:
                db.execute(self.statement,(second,1,2,3,1))
            return db.execute("SELECT last_active_at FROM persistent_workspaces").fetchone()[0]
        finally:
            db.close()

    def expired(self,delay,recorded,now):
        return self.invoke(delay,recorded,now)=="true"

    def test_rd011_delay_120_at_second_220_uses_the_signal_at_second_159(self):
        stamp=self.value(120,159)
        self.assertEqual(stamp,159)
        self.assertFalse(self.expired(120,stamp,220))
        self.assertFalse(self.expired(120,stamp,278))
        self.assertTrue(self.expired(120,stamp,279))

    def test_repeated_out_of_order_ticks_never_roll_the_recorded_time_back(self):
        self.assertEqual(self.value(120,160,119,120,160),160)
        self.assertEqual(self.value(120,160,200,199,179,161),200)
        self.assertFalse(self.expired(120,200,199))

    def test_disabled_timer_and_time_before_the_deadline_cannot_trigger_expiry(self):
        self.assertFalse(self.expired(0,100,99999))
        self.assertFalse(self.expired(60,100,159))
        self.assertTrue(self.expired(60,100,160))

    def test_longer_policies_keep_the_documented_two_thirds_of_inactivity(self):
        for delay in (90,120,180,181,300,1800,86400):
            gap=min(60,delay//3)
            last=100+gap-1
            stored=self.value(delay,last)
            self.assertTrue(self.expired(delay,stored,100+delay))
            self.assertGreaterEqual(3*(100+delay-last),2*delay)
            self.assertEqual(self.value(delay,last+1),last+1)

    def test_m338_aig_g_aig_005_the_minimum_delay_must_also_preserve_two_thirds_of_inactivity(self):
        delay=60
        self.assertEqual(self.value(delay,130),130)
        stored=self.value(delay,129)
        # 160 - 129 = 31 seconds, below the promised minimum of 40 seconds.
        triggered=self.expired(delay,stored,160)
        affected=[]
        for delay in range(60,91):
            latest=129
            stamp=self.value(delay,latest)
            if 3*(delay+stamp-latest)<2*delay:
                affected.append(delay)
        print("delays below two-thirds after a signal at 129:",affected)
        self.assertEqual((triggered,affected),(False,[]),
                         f"delay={delay}, last=129, stored={stored}, now=160, actual=31, minimum=40")

    def test_intermediate_delays_observe_the_two_thirds_boundary(self):
        for delay in range(87,91):
            latest=129
            stamp=self.value(delay,latest)
            self.assertGreaterEqual(3*(delay+stamp-latest),2*delay)
            self.assertFalse(self.expired(delay,stamp,latest+(2*delay+2)//3-1))


if __name__=="__main__":
    unittest.main()
