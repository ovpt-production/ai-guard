"""Follow the documented Quick Start commands through their public port arguments.

Only the selected Make recipe lines for port options are evaluated. A local
printf recorder stands in for the launcher and no stack is started.
"""
from pathlib import Path
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
LANGS=("docs/quickstart.md","docs/quickstart.en.md")
DOCS=("README.md","README.fr.md",*LANGS,"examples/README.md","examples/README.fr.md")
MAKE=(ROOT/"Makefile").read_text()
STACKS=(ROOT/"mk/stacks.mk").read_text()


def assignment(variable):
    found=re.search(r"^"+re.escape(variable)+r"\s+\?=\s+([^ \n]+)",MAKE,re.M)
    return found[0]


def defaults():
    keys=["DASHBOARD_PORT","GATEWAY_PORT","LOCAL_AI_PORT"]
    return "\n".join(assignment(k) for k in keys)


def run_recipe(home,target,lines,params=(),extra=None):
    """Expand Make with its own defaults but a recording command as the sole recipe."""
    path=home/"Makefile"
    path.write_text(defaults()+"\n"+target+":\n\t@printf '%s\\n' "+lines+"\n")
    env={"PATH":os.environ["PATH"],"HOME":str(home),"TMPDIR":str(home)}
    result=subprocess.run([shutil.which("make"),"--no-print-directory",target,*params],cwd=home,
                          env=env|(extra or {}),capture_output=True,text=True,timeout=10)
    if result.returncode:
        raise AssertionError("isolated recipe expansion failed")
    return result.stdout.splitlines()


def base_ports(home,argv=(),env=None):
    # The original target forwards both arguments in each of its three lanes.
    start=MAKE.split("\nquickstart:",1)[1].split("\nup:",1)[0]
    clauses=re.findall(r'GATEWAY_PORT="\$\(GATEWAY_PORT\)" DASHBOARD_PORT="\$\(DASHBOARD_PORT\)"',start)
    assert len(clauses)==3 and len(set(clauses))==1
    vals=run_recipe(home,"quickstart",clauses[0],argv,env)
    return tuple(int(s.split("=")[1]) for s in vals)


def demo_ports(home,argv=(),env=None,target="demo"):
    script=MAKE.split("\n"+target+":",1)[1].split("\n\n",1)[0]
    parts=re.findall(r'--(?:gateway|dashboard)-port "\$\([A-Z_]+\)"',script)
    assert len(parts)==2
    vals=run_recipe(home,target," ".join(parts),argv,env)
    return int(vals[vals.index("--gateway-port")+1]),int(vals[vals.index("--dashboard-port")+1])


class Guides(unittest.TestCase):
    def setUp(self):
        self.home=Path(self.enterContext(tempfile.TemporaryDirectory(prefix="m338f-guide-")))

    def walkthrough(self,guide):
        text=(ROOT/guide).read_text()
        start=re.search(r"make quickstart +(?:[A-Z_]+=\d+ +)*[A-Z_]+=\d+",text)
        self.assertIsNotNone(start)
        nxt=re.search(r"^make demo(?: [A-Z_]+=\d+)*$",text[start.end():],re.M)
        self.assertIsNotNone(nxt)
        actual=base_ports(self.home,shlex.split(start[0])[2:])
        self.assertEqual(actual,(18789,14009))
        self.assertEqual(demo_ports(self.home,shlex.split(nxt[0])[2:]),actual,
                         "following the next command as printed loses both selected ports")

    def test_quickstart_fr_remains_on_selected_ports(self):
        self.walkthrough(LANGS[0])

    def test_quickstart_en_remains_on_selected_ports(self):
        self.walkthrough(LANGS[1])

    def test_fresh_terminal_with_default_ports(self):
        self.assertEqual(base_ports(self.home),(8787,4000))
        self.assertEqual(base_ports(self.home),demo_ports(self.home))

    def test_explicit_repetition_preserves_ports(self):
        args=["DASHBOARD_PORT=14009","GATEWAY_PORT=18789"]
        self.assertEqual(base_ports(self.home,args),demo_ports(self.home,args))

    def test_exported_shell_settings_preserve_ports(self):
        env={"DASHBOARD_PORT":"14009","GATEWAY_PORT":"18789"}
        self.assertEqual(base_ports(self.home,env=env),demo_ports(self.home,env=env))
        self.assertEqual(demo_ports(self.home,env=env),(18789,14009))

    def test_alternate_port_reaches_smoke_when_supplied(self):
        args=["DASHBOARD_PORT=14009","GATEWAY_PORT=18789"]
        self.assertEqual(base_ports(self.home,args),demo_ports(self.home,args,target="test-quick"))

    def test_declared_links_019(self):
        for guide in DOCS:
            with self.subTest(guide=guide):
                file=ROOT/guide
                local=[p for p in re.findall(r"\]\(([^)# ]+)",file.read_text())
                       if not re.match(r"[a-z]+:",p,re.I)]
                self.assertGreater(len(local),0)
                self.assertFalse([p for p in local if not (file.parent/p).exists()])

    def test_qwen_020_reaches_existing_recipe(self):
        for guide in DOCS[:2]:
            with self.subTest(guide=guide):
                row,=[line for line in (ROOT/guide).read_text().splitlines() if line.startswith("| **") and "Qwen2.5" in line]
                command=re.search(r"make (docker-local-[\w-]+)",row)[1]
                target=re.search(r"^"+re.escape(command)+r":([^\n]+)\n((?:\t[^\n]*\n)+)",STACKS,re.M)
                self.assertIsNotNone(target)
                self.assertIn("build-images-docker",target[1])
                files=re.findall(r"(?:--env-file|-f) ([\w./-]+\.(?:example|yaml))",target[2])
                self.assertIn("deploy/local-ai/compose.yaml",files)
                self.assertIn("examples/env/local-ai-qwen.env.example",files)
                self.assertTrue(all((ROOT/f).is_file() for f in files))

    def test_profile_and_compose_defaults(self):
        for path in [".env.example","examples/env/local-sqlite.env.example"]:
            with self.subTest(profile=path):
                data=(ROOT/path).read_text()
                values=tuple(int(re.search("^AI_GUARD_"+k+r"=(\d+)$",data,re.M)[1])
                             for k in ("GATEWAY_PORT","DASHBOARD_PORT"))
                self.assertEqual(values,base_ports(self.home))
                ports=(ROOT/"deploy/docker/compose.yaml").read_text()
                for var,n in zip(("GATEWAY_PORT","DASHBOARD_PORT"),values,strict=True):
                    self.assertIn("127.0.0.1:$"+"{AI_GUARD_"+var+":-"+str(n)+"}:"+str(n),ports)

    def test_qwen_profile_and_compose_default(self):
        n=run_recipe(self.home,"selected",'"$(LOCAL_AI_PORT)"')[0]
        self.assertEqual(n,"18090")
        self.assertIn("AI_GUARD_LOCAL_AI_PORT="+n,(ROOT/"examples/env/local-ai-qwen.env.example").read_text())
        self.assertIn("127.0.0.1:$"+"{AI_GUARD_LOCAL_AI_PORT:-"+n+"}:8080",
                      (ROOT/"deploy/local-ai/compose.yaml").read_text())

    def test_overlays_and_command_paths(self):
        targets={m[1]:m[2].split() for m in re.finditer(r"^([\w-]+):([^\n]*)",MAKE+"\n"+STACKS,re.M)}
        self.assertIn("native-local-sqlite",targets)
        self.assertEqual(targets["up-k8s"],["k8s-local-up","k8s-local-doctor"])
        self.assertTrue(all(name in targets for name in targets["up-k8s"]))
        self.assertTrue((ROOT/"examples/scenarios/07-kubernetes-local-and-aifm/run.sh").is_file())
        self.assertTrue((ROOT/"examples/scenarios/01-quickstart-first-run/run.sh").is_file())


if __name__=="__main__":
    unittest.main(verbosity=2)

