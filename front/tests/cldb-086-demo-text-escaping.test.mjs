// CLDB-086: a demo title, promise or chapter may quote HTML (<id>, <dialog>). Captions and the showcase page show it in full.
// The real generators run on a small library in a temporary folder; only ffprobe and ffmpeg are replaced.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { runInNewContext } from "node:vm";

// A time before --> does not make a timing line: only a line that starts with a time is one.
const quoted = ["Lien proxy UI (/ui-proxy/workspaces/<id>)", "Alerte dans `<dialog>` & reprise", "a &lt; b", "Simulateur --> Egress", 'Élodie 👩‍💻 "R&D"',
  "Coupure de 1:02,500 --> 1:03,000 <id>"];
const text = 'Alerte "<dialog>" à 1:02,500 --> lien /<id> & a &lt; b';
// Timing lines a person may leave in an SRT file and a player still reads: dots and no spaces, spaces before the time, no hours.
const byHand = ["00:00:00.250-->00:00:00.900", "  00:00:01,250 --> 00:00:01,900", "00:02.250 --> 00:02.900"];

// One demo with a complete report, as helpers/triple-oracle.ts writes it. It is also a chapter of the master reel.
const slug = "04-egress-control-and-simulator";
const at = "2026-12-24T12:00:00.000Z";
const video = { pass: true, file: "demo.mp4", width: 1920, height: 1080, codec_name: "h264", pix_fmt: "yuv420p", r_frame_rate: "30/1",
  audio_codec: "aac", audio_sample_rate: 48_000, duration_sec: 42, size_bytes: 20_000 };
const report = { schema_version: "ovpt.quadruple-oracle.v2", slug, generated_at: at, log_source: "test", verdict: "PASS", video_ffprobe: video,
  counts: { ui_mutations: 0, probes: 1, probes_failed: 0, geometry_shots: 0, geometry_failed: 0 }, mutations: [], geometry: [],
  probes: [{ oracle: "ui", name: "accueil", expected: "visible", observed: true, pass: true, at }] };
const media = { format: { duration: "42" }, streams: [{ ...video, codec_type: "video" }, { codec_type: "audio", codec_name: "aac", sample_rate: "48000" }] };

mock.method(childProcess, "execFileSync", (tool, args) => {
  if (tool.endsWith("ffmpeg")) writeFileSync(args.at(-1), "");
  return JSON.stringify(media);
});
syncBuiltinESMExports();
mock.method(console, "log", () => {});
// Reel captions come from labels written in the generator: here each label is the quoted text, after "EN" in the English track.
registerHooks({ load(url, context, next) {
  const script = next(url, context);
  if (url.includes("/generate-showcase.mjs")) {
    script.source = Buffer.from(script.source).toString().replace(/(\{ slug: .*? label: )"[^"]*"(, labelEn: )"[^"]*"/g,
      (segment, label, labelEn) => label + JSON.stringify(text) + labelEn + JSON.stringify(`EN ${text}`));
  }
  return script;
} });

const temporary = mkdtempSync(join(tmpdir(), "cldb-086-"));
after(() => rmSync(temporary, { recursive: true, force: true }));

/** Writes a library of one demo, runs one generator on it and returns a reader of the published files. */
async function publish(library, generator, files) {
  const root = join(temporary, library);
  mkdirSync(join(root, slug, "steps"), { recursive: true });
  const demo = { "demo.mp4": "0".repeat(video.size_bytes), "thumbnail.png": "", "steps/01.png": "", "youtube-description.md": "",
    "summary.md": "# Accueil\n", "chapters.txt": "00:00 Accueil\n", "backend-probes.json": JSON.stringify(report), ...files };
  for (const [file, content] of Object.entries(demo)) writeFileSync(join(root, slug, file), content);
  process.env.AI_GUARD_DEMO_OUT_DIR = root;
  await import(`../e2e/demos/generate-${generator}.mjs?library=${library}`);
  return (file) => readFileSync(join(root, file), "utf8");
}

/** What a reader sees: a tag disappears, an entity is decoded. */
const shown = (markup) => markup.replace(/<[^>]*>?/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const cues = (track) => track.replace("WEBVTT\n\n", "").trimEnd().split(/(?:\r?\n){2,}/).map((cue) => {
  const [, timing, ...lines] = cue.split(/\r?\n/);
  return { timing, caption: lines.join("\n") };
});

/** A player must show the text of the SRT track. In WebVTT, a line holding --> also ends the caption. */
function assertSameCaptions(srt, vtt) {
  const [expected, actual] = [cues(srt), cues(vtt)];
  assert.equal(actual.length, expected.length);
  expected.forEach(({ timing, caption }, i) => {
    assert.equal(actual[i].timing, timing.replaceAll(",", "."), "une ligne de temps a changé : le sous-titre ne s’affiche plus");
    const seen = shown(actual[i].caption.split(/^.*-->/m)[0]);
    assert.equal(seen, caption, `le sous-titre affiche « ${seen} » au lieu de « ${caption} »`);
  });
}

for (const [name, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`cldb_086_un_sous_titre_affiche_tout_son_texte (${name})`, async () => {
    // French track retouched by hand, English track written from the chapters.
    const srt = quoted.map((line, i) => [i + 1, byHand[i] ?? `00:00:0${i},250 --> 00:00:0${i},900`, line, ""].join(eol)).join(eol);
    const chapters = quoted.map((line, i) => `00:0${i} ${line}`).join(eol);
    const read = await publish(name, "index", { "subtitles.fr.srt": srt, "chapters.txt": chapters });
    assertSameCaptions(srt, read(`${slug}/subtitles.fr.vtt`));
    assertSameCaptions(read(`${slug}/subtitles.en.srt`), read(`${slug}/subtitles.en.vtt`));
  });
}

const title = "Script `<!--<script></SCRIPT><id>` neutralisé";
let published;
const showcase = () => (published ??= publish("showcase", "showcase", { "summary.md": `# ${title}\n` }));

for (const [language, suffix, caption] of [["fr", "", text], ["en", ".en", `EN ${text}`]]) {
  test(`cldb_086_une_bande_annonce_affiche_tout_son_sous_titre (${language})`, async () => {
    const [srt, vtt] = ["srt", "vtt"].map((type) => `00-ai-guard-master-showcase${suffix}.${type}`).map(await showcase());
    assert.equal(cues(srt)[0].caption, caption);
    assertSameCaptions(srt, vtt);
  });
}

test("cldb_086_un_titre_ne_coupe_pas_les_donnees_de_la_page", async () => {
  const page = (await showcase())("showcase.html");
  // The block ends at </script>, in any letter case. After <!--<script>, the browser no longer finds that end.
  const data = page.split('<script id="showcase-data" type="application/json">')[1].split(/<\/script|<!--/i)[0];
  assert.ok(data.endsWith("}"), `le navigateur arrête les données à « ${data.slice(-20)} » : la vitrine reste vide`);
  assert.equal(JSON.parse(data).demos[0].title, title);
});

/** Runs the page script with the quoted text everywhere, while the reader searches for a part of it. */
async function display() {
  const page = (await showcase())("showcase.html");
  const elements = {};
  const element = () => ({ value: "/<id>", style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains() {} },
    addEventListener() {}, appendChild() {}, querySelectorAll: () => [] });
  const document = { getElementById: (id) => (elements[id] ??= element()), createElement: element, querySelectorAll: () => [] };
  document.getElementById("showcase-data").textContent = JSON.stringify({
    reels: [{ key: "reel", title: text, promise: text, chapters: [{ sec: 0, ts: "00:00", label: text }] }],
    demos: [{ slug, title: text, promise: text, chapters: [], steps: [] }],
    matrix: { features: [{ id: "F01", feature: text, status: "PASS", branches: { B1_nominal: text, B2_edit_delete: text,
      B3_validation_unicode: text, B4_rbac_isolation: text, B5_resilience: text, B6_workspaces_hybrides: text } }] },
    comparePairs: [{ id: "pair", title: text, beforeLabel: text, afterLabel: text }],
  });
  runInNewContext(page.slice(page.lastIndexOf("<script>") + 8, page.lastIndexOf("</script>")), { document, window: { addEventListener() {} } });
  return elements;
}

for (const [id, area, count] of [["spotlight-bar", "bandes-annonces", 1], ["chapters", "chapitres", 1], ["catalog", "catalogue", 2],
  ["matrix-table", "matrice", 7], ["compare-tabs", "comparateur", 1]]) {
  test(`cldb_086_la_vitrine_affiche_les_textes_en_entier (${area})`, async () => {
    const seen = shown((await display())[id].innerHTML.replaceAll("&quot;", '"'));
    assert.equal(seen.split(text).length - 1, count, `${area} : la page affiche « ${seen} » au lieu de « ${text} »`);
  });
}

test("cldb_086_les_textes_deja_corrects_ne_changent_pas", async () => {
  const elements = await display();
  for (const id of ["active-title", "active-promise", "compare-before-lbl", "compare-after-lbl"]) assert.equal(elements[id].textContent, text);
});
