"""M338 • FR/EN. Python 3 + Node >=22.13. No install or browser.

Extract the actual typed helpers and catalog registry from the current checkout.
The component probes execute only the named expressions, with synthetic inputs.
Any incompatible refactoring stops the harness instead of reporting a product bug.
"""
import json
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / "front/src"
I18N = UI / "i18n"


def read(path):
    return path.read_text(encoding="utf-8")


def extract(text, pattern, group=0):
    match = re.search(pattern, text, re.MULTILINE | re.DOTALL)
    if not match:
        raise RuntimeError(f"Fixture source changed, review {pattern!r}")
    return match[group]


def functions(text, *names):
    return "\n".join(extract(text, rf"^(?:export )?function {name}\(.*?^\}}") for name in names)


def probe():
    # Keep the product locale metadata, fallback logic, translations and templates intact.
    registry = read(I18N / "locales/index.ts")
    registry = re.sub(r"^import [^\n]+", "", registry, flags=re.MULTILINE)
    chunks = [registry]
    panel = read(UI / "views/WorkspacesView.tsx")
    labels = read(UI / "human-display.ts")
    chunks += [functions(read(UI / "persistent-workspaces-model.ts"),"formatWorkspaceStorageCapacity"),
               functions(panel,"formatPvcCapacity")]
    chunks += [functions(panel,"formatUsedBytes"),functions(labels,"formatBytesShort","isPlural")]
    script = "\n".join(chunks).replace("\nexport ", "\n")
    catalog = {code: json.loads(read(I18N / f"locales/{code}.json")) for code in ("fr", "en")}
    harness = r"""
const { stripTypeScriptTypes } = require("node:module");
const { runInNewContext } = require("node:vm");
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const {fr, en} = input.catalog;
const source = stripTypeScriptTypes(input.script, {mode:"transform"});
const value = runInNewContext(source, {fr,en,frMessages:fr,enMessages:en}, {timeout:8000});
process.stdout.write(JSON.stringify(value));
"""
    # Compile and evaluate in memory, no generated modules or product writes.
    script += r"""
const matrix = {};
for (const language of ["fr", "en"]) {
  const values = {};
  const render=(key,params)=>translateMessage(language,key,params);
  const dictionary = SUPPORTED_LOCALES.find(entry => entry.code === language).messages;
  const markers = {};
  let inspected = 0;
  let seen = 0;
  for (const [key, template] of Object.entries(dictionary)) {
    const names = [...template.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map(m=>m[1]);
    if (!names.length) continue;
    const args = Object.fromEntries([...new Set(names)].map((name,i)=>[name, "Été $& — " + i]));
    const out = render(key, args);
    if (names.some(name => !out.includes(args[name])) || /\{\{\s*[\w.-]+\s*\}\}/.test(out))
      markers[key] = "unresolved";
    inspected++; seen += names.length;
  }
  values.catalog = {inspected, seen, markers};
    for(const n of [0,1,4096,1048576,1073741824]) {
    values[n] = [formatUsedBytes(n,language),formatBytesShort(n,language)];
  }
  values.capacity = formatPvcCapacity({resources:{storage_gib:1,storage_mib:256}},language);
  values.plurals=[0,1,2].map(n=>isPlural(n,language));
  matrix[language] = values;
}
matrix;
"""
    response = subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", "-e", harness],
        input=json.dumps({"catalog": catalog, "script": script}), text=True,
        cwd=ROOT, timeout=20, capture_output=True,
    )
    if response.returncode:
        raise RuntimeError("Node helper extraction failed. " + response.stderr[:700])
    return json.loads(response.stdout)


class LocaleParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.values = probe()
        print(json.dumps(cls.values, ensure_ascii=False, sort_keys=True), flush=True)

    def test_dictionary_renders_supplied_arguments_literally(self):
        for lang, values in self.values.items():
            report = values["catalog"]
            self.assertGreater(report["inspected"], 0, lang)
            self.assertEqual(report["markers"], {}, lang)

    def test_control_boundaries_and_plural(self):
        self.assertEqual(self.values["fr"]["plurals"], [False,False,True])
        self.assertEqual(self.values["en"]["plurals"], [True,False,True])
        for row in self.values.values():
            self.assertNotEqual(row["0"][0], row["1048576"][0])
            self.assertNotEqual(row["1048576"][0], row["1073741824"][0])
            self.assertNotEqual(row["4096"][1], row["1048576"][1])

    def test_pvc_usage_distinguishes_four_kib_from_one_mib(self):
        self.assertEqual([k for k,row in self.values.items()
                          if row["4096"][0] == row["1048576"][0]], [])


    def test_workspace_capacity_uses_declared_mib(self):
        self.assertEqual(self.values["fr"]["capacity"], "256 Mio")
        self.assertEqual(self.values["en"]["capacity"], "256 MiB")


if __name__ == "__main__":
    unittest.main(verbosity=2)
