"""Functional Quick Start contract, isolated snippets only.

The Make fragments use the checkout's exact defaults, option selection, wait
and diagnostic rules. The isolated path has no runtime, service or network
program. Endpoints, timers and application launches are recorded in memory
or in a temporary working directory. Node evaluates its real version rule.
"""
import json
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
LINES=(ROOT/"Makefile").read_text().splitlines()
MAKE=shutil.which("make")
NODE=shutil.which("node")
SITE=ROOT/"front/package.json"


def section(start,stop,*,after=0):
    i=next(i for i,s in enumerate(LINES) if i>=after and s.strip().startswith(start))
    j=next(j for j,s in enumerate(LINES) if j>i and s.strip().startswith(stop))
    return LINES[i:j]


def start_of(target):
    return next(i for i,x in enumerate(LINES) if x.startswith(target+":"))


def settings(*keys):
    return "\n".join(next(x for x in LINES if re.match("^"+k+r"\s*\?=",x)) for k in keys)


def script(root,name,code):
    file=root/name
    file.write_text("#!/bin/sh\nset -eu\n"+code+"\n")
    file.chmod(0o700)


class QuickFixture(unittest.TestCase):
    def setUp(self):
        self.home=Path(self.enterContext(tempfile.TemporaryDirectory(prefix="m338f-ag-")))
        self.tools=self.home/"bin"
        self.tools.mkdir()
        self.log=self.home/"commands"
        self.log.touch()
        self.env={"HOME":str(self.home),"TMPDIR":str(self.home),"PATH":str(self.tools),"REC":str(self.log)}
        self.config=settings("PROFILE","QUICKSTART_PROFILE","QUICKSTART_MODE","GATEWAY_PORT","DASHBOARD_PORT")

    def calls(self):
        return self.log.read_text().splitlines()

    def make(self,lines,**params):
        self.assertTrue(all(x.startswith("\t") for x in lines))
        data=self.config+"\nprobe:\n\t@set -eu; \\\n"+"\n".join(lines)+"\n"
        (self.home/"Makefile").write_text(data)
        return subprocess.run([MAKE,'--no-print-directory','probe',*(f"{k}={v}" for k,v in params.items())],
                              cwd=self.home,env=self.env,capture_output=True,text=True,timeout=10)


class Workstation(QuickFixture):
    def check_runtime(self,release=None,with_npm=True,mode="native",package=None):
        for prog in ("sed","head"):
            (self.tools/prog).symlink_to(shutil.which(prog))
        if release is not None:
            script(self.tools,"node",'if [ "$1" = "--version" ]; then echo '+shlex.quote(release)+'; exit 0; fi\nexec '+shlex.quote(NODE)+' "$@"')
        if with_npm:
            script(self.tools,"npm","echo 10.1")
        (self.home/"front").mkdir()
        (self.home/"front/package.json").write_text(package or SITE.read_text())
        checks=section("node_req=$$(sed",'if [ -n "$(OPENSSL_BIN)"')
        verdict=section('if [ "$$issues" -gt 0 ]',"check-ports:")
        verdict=[x for x in verdict if x.startswith("\t")]
        self.assertGreaterEqual(len(checks),10)
        self.assertIn("issues",verdict[0])
        return self.make(["\tissues=0; \\"]+checks+verdict,QUICKSTART_MODE=mode)

    def test_minimum_node_021(self):
        version=json.loads(SITE.read_text())["engines"]["node"].removeprefix(">=")
        p=self.check_runtime("v"+version)
        self.assertEqual(p.returncode,0)
        self.assertRegex(p.stdout,r"\[OK\]\s+Node/npm")
        self.assertIn(version,p.stdout)

    def test_below_minimum_is_reported_as_warning_021(self):
        p=self.check_runtime("v22.11.0")
        self.assertRegex(p.stdout,r"\[WARN\]\s+Node/npm")
        self.assertIn(json.loads(SITE.read_text())["engines"]["node"],p.stdout)

    def test_higher_major_accepted(self):
        p=self.check_runtime("v24.0.0")
        self.assertEqual(p.returncode,0)
        self.assertRegex(p.stdout,r"\[OK\]\s+Node/npm")

    def test_native_node_absent_cannot_be_ready(self):
        p=self.check_runtime()
        self.assertRegex(p.stdout,r"\[WARN\]\s+Node/npm")
        self.assertNotEqual(p.returncode,0,"explicit native stack accepted without Node")

    def test_native_npm_absent_cannot_be_ready(self):
        p=self.check_runtime("v22.23.5",with_npm=False)
        self.assertRegex(p.stdout,r"\[WARN\]\s+Node/npm")
        self.assertNotEqual(p.returncode,0,"explicit native stack accepted without npm")

    def test_native_too_old_no_ready_advice(self):
        p=self.check_runtime("v20.0.0")
        self.assertIn("trop ancien",p.stdout)
        self.assertNotIn("Poste prêt",p.stdout,"native build gets an unconditional readiness statement")

    def test_non_numeric_version_is_not_success(self):
        p=self.check_runtime("devel")
        self.assertNotRegex(p.stdout,r"\[OK\]\s+Node/npm")

    def test_container_profile_does_not_require_local_node(self):
        p=self.check_runtime(mode="docker")
        self.assertEqual(p.returncode,0)
        self.assertIn("Poste prêt",p.stdout)

    def test_native_target_depends_on_frontend(self):
        text=(ROOT/"mk/stacks.mk").read_text()
        self.assertIn("build-front",re.search(r"^native-local-sqlite:(.*)$",text,re.M)[1].split())
        deps=text.split("build-front:",1)[1].split("\n\n",1)[0]
        self.assertIn("command -v node",deps)
        self.assertIn("command -v npm",deps)
        self.assertIn("exit 1",deps)


class Selection(QuickFixture):
    def select(self,mode,**kw):
        raw=section('mode="$(QUICKSTART_MODE)"',"printf '[quickstart] Attente",after=start_of("quickstart"))
        # Explicit modes do not need host discovery. Keep neither its commands
        # nor any post-selection setup: only the conditional and target dispatch.
        data=[raw[0]]
        start=next(i for i,s in enumerate(raw) if s.strip().startswith("printf '[quickstart] Mode"))
        for s in raw[start:]:
            t=s.strip()
            if t.startswith(("if ","elif ","else ","fi;","$(MAKE)","printf ")):
                data.append(s)
        self.assertEqual(len([s for s in data if "$(MAKE)" in s]),3)
        script(self.tools,"record",'printf "%s\\n" "$*" >>"$REC"')
        return self.make(data+["\t: "],MAKE=str(self.tools/"record"),QUICKSTART_MODE=mode,**kw)

    def test_native_routes_both_user_ports(self):
        p=self.select("native",GATEWAY_PORT=18789,DASHBOARD_PORT=14009)
        self.assertEqual(p.returncode,0)
        self.assertEqual(self.calls(),["--no-print-directory native-local-sqlite PROFILE=debug GATEWAY_PORT=18789 DASHBOARD_PORT=14009"])

    def test_container_dispatches_release(self):
        p=self.select("docker",QUICKSTART_PROFILE="release")
        self.assertEqual(p.returncode,0)
        self.assertEqual(len(self.calls()),1)
        self.assertIn("docker-local-sqlite PROFILE=release",self.calls()[0])
        self.assertNotIn("SKIP_IMAGE_BUILD=1",self.calls()[0])

    def test_cached_dispatch_keeps_the_rebuild_flag(self):
        p=self.select("docker-cached")
        self.assertEqual(p.returncode,0)
        self.assertIn("docker-local-sqlite",self.calls()[0])
        self.assertIn("SKIP_IMAGE_BUILD=1",self.calls()[0])

    def test_typo_does_not_dispatch_native(self):
        p=self.select("doker")
        self.assertFalse(self.calls(),"dispatcher issued a native target on an unknown mode")
        self.assertNotEqual(p.returncode,0)

    def test_empty_override_does_not_dispatch_native(self):
        p=self.select("")
        self.assertFalse(self.calls(),"empty user override silently became native")
        self.assertNotEqual(p.returncode,0)


class Waiting(QuickFixture):
    def run_checks(self,*,gateway=0,dashboard=0,mode="test",expected=None,**params):
        # curl and sleep are local event recorders, not host programs.
        script(self.tools,"curl",r'''
for arg in "$@"; do case "$arg" in http://127.0.0.1:*) url=$arg ;; esac; done
printf "read:%s\n" "$url" >>"$REC"
case "$url" in
  *":$GW/healthz") fail=$GW_FAIL ;;
  *":$DB/healthz") fail=$DB_FAIL ;;
  *) exit 92 ;;
esac
count=0
while IFS= read -r rec; do if [ "$rec" = "read:$url" ]; then count=$((count+1)); fi; done <"$REC"
if [ "$count" -le "$fail" ]; then exit 28; fi
exit 0
''')
        script(self.tools,"sleep",'printf "pause:%s\\n" "$1" >>"$REC"')
        self.env.update(GW=str(params.get("GATEWAY_PORT",8787)),DB=str(params.get("DASHBOARD_PORT",4000)),
                        GW_FAIL=str(gateway),DB_FAIL=str(dashboard))
        if mode=="test":
            raw=section("printf '\\n=== ai-guard test-quick","bash examples/",after=start_of("test-quick"))
        else:
            raw=section("printf '[quickstart] Attente","printf '[quickstart] Smoke",after=start_of("quickstart"))
        return self.make(raw+['\tprintf "reached-next-step\\n"'],**params)

    def test_gateway_failure_stops_before_dashboard(self):
        p=self.run_checks(gateway=1)
        self.assertNotEqual(p.returncode,0)
        self.assertEqual(self.calls(),["read:http://127.0.0.1:8787/healthz"])
        self.assertNotIn("reached-next-step",p.stdout)

    def test_dashboard_failure_stops_before_example(self):
        p=self.run_checks(dashboard=1)
        self.assertNotEqual(p.returncode,0)
        self.assertEqual(len(self.calls()),2)
        self.assertIn("Dashboard",p.stderr)
        self.assertNotIn("reached-next-step",p.stdout)

    def test_healthy_endpoints_on_documented_ports(self):
        p=self.run_checks(GATEWAY_PORT=18789,DASHBOARD_PORT=14009)
        self.assertEqual(p.returncode,0)
        self.assertEqual(self.calls(),["read:http://127.0.0.1:18789/healthz","read:http://127.0.0.1:14009/healthz"])
        self.assertIn("reached-next-step",p.stdout)

    def test_same_port_cannot_confirm_two_roles(self):
        p=self.run_checks(GATEWAY_PORT=4000,DASHBOARD_PORT=4000)
        self.assertNotIn("reached-next-step",p.stdout,
                         "gate progressed after calling the same health endpoint twice")

    def test_invalid_port_syntax_rejected_before_first_invocation(self):
        self.run_checks(DASHBOARD_PORT="70001")
        self.assertFalse(self.calls(),"an out-of-range port reached the transport")

    def test_first_success_without_wait(self):
        p=self.run_checks(mode="start")
        self.assertIn("reached-next-step",p.stdout)
        self.assertEqual(len(self.calls()),2)

    def test_recover_after_two_failed_dashboard_checks(self):
        p=self.run_checks(mode="start",dashboard=2)
        self.assertEqual(p.returncode,0)
        self.assertEqual(self.calls().count("pause:1"),2)
        self.assertEqual(self.calls().count("read:http://127.0.0.1:8787/healthz"),3)

    def test_fifteenth_check_can_still_succeed(self):
        p=self.run_checks(mode="start",dashboard=14)
        self.assertEqual(p.returncode,0)
        self.assertEqual(self.calls().count("pause:1"),14)

    def test_no_wait_after_terminal_failure(self):
        p=self.run_checks(mode="start",dashboard=15)
        self.assertNotEqual(p.returncode,0)
        self.assertEqual(self.calls().count("read:http://127.0.0.1:4000/healthz"),15)
        self.assertEqual(self.calls().count("pause:1"),14,"extra sleep without another attempt")

    def test_failure_diagnostic_accounts_for_time_spent_waiting(self):
        p=self.run_checks(mode="start",gateway=15)
        pauses=self.calls().count("pause:1")
        simulated_elapsed=pauses+2*sum(x.startswith("read:") for x in self.calls())
        self.assertNotEqual(p.returncode,0)
        self.assertGreater(simulated_elapsed,15)
        self.assertNotIn("après 15s",p.stderr,"15 attempts with a 2s client timeout can exceed 15s")


if __name__=="__main__":
    unittest.main(verbosity=2)

