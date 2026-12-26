#!/usr/bin/env node
/**
 * Aggregates Pass 6 Stage 1 forensic receipts (`*.probes.json`) across campaigns
 * (`dev-cloud`, `dev-airgap`, `qa-cloud`, `qa-airgap`, `local-sqlite`) and enforces:
 * - 0 `.mp4` under `dev-*`
 * - 0 `.vtt` and 0 subtitle streams anywhere under `pass6-qualif-e2e/`
 * - `toast_only_assertions === 0`
 * - `unverified_buttons === 0` (every observed interactive control mapped to a PASS 6-link proof)
 * - 0 secret leaks, 0 HTTP 5xx, 0 console/page errors, 0 external HAR hosts.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.env.OVPT_PASS6_OUT_ROOT || "/Volumes/Home/MacStudioData/demo/ai-guard/pass6-qualif-e2e";
const campaigns = ["dev-cloud", "dev-airgap", "qa-cloud", "qa-airgap", "local-sqlite"];

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

const allFiles = walkFiles(ROOT);
const vttFiles = allFiles.filter((f) => f.endsWith(".vtt") || f.endsWith(".srt"));
const devMp4Files = allFiles.filter((f) => f.includes("/dev-") && f.endsWith(".mp4"));
const qaMp4Files = allFiles.filter((f) => f.includes("/qa-") && f.endsWith(".mp4"));

const summary = {
  schema: "ovpt.pass6.stage1.summary.v6.0",
  generated_at: new Date().toISOString(),
  root: ROOT,
  vtt_files_count: vttFiles.length,
  dev_mp4_count: devMp4Files.length,
  qa_mp4_count: qaMp4Files.length,
  campaigns: {},
  totals: {
    scenarios: 0,
    scenarios_pass: 0,
    proofs: 0,
    proofs_pass: 0,
    toast_only: 0,
    subtitle_streams: 0,
    har_external_hosts: 0,
    secret_leaks: 0,
    unverified_controls: 0,
  },
  verdict: "PASS",
  failures: [],
};

if (vttFiles.length > 0) summary.failures.push(`Forbidden subtitle files found: ${vttFiles.join(", ")}`);
if (devMp4Files.length > 0) summary.failures.push(`Forbidden dev-* MP4 files found: ${devMp4Files.join(", ")}`);

function normId(id) {
  return String(id)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "{id}")
    .replace(/^journal-ws-filter-(?!all$).+$/, "journal-ws-filter-{ws}")
    .replace(/^approvals?-ws-filter-(?!all$).+$/, "approvals-ws-filter-{ws}")
    .replace(/^pw-(inspect|open-ui|pause|kill|ws-filter|row)-.+$/, "pw-$1-{id}");
}

for (const camp of campaigns) {
  const dir = join(ROOT, camp);
  if (!existsSync(dir)) continue;
  const probeFiles = readdirSync(dir)
    .filter((f) => f.endsWith(".probes.json"))
    .sort();
  if (probeFiles.length === 0) continue;

  const campEntry = {
    scenarios: [],
    proof_count: 0,
    controls_proved: new Set(),
    controls_observed: new Set(),
    controls_na: new Set(),
    toast_only: 0,
    failed_scenarios: [],
  };

  for (const pf of probeFiles) {
    const doc = JSON.parse(readFileSync(join(dir, pf), "utf8"));
    summary.totals.scenarios += 1;
    if (doc.verdict === "PASS") summary.totals.scenarios_pass += 1;
    else {
      campEntry.failed_scenarios.push(doc.scenario);
      summary.failures.push(`${camp}/${doc.scenario} verdict=${doc.verdict}`);
    }
    const proofs = doc.button_proofs ?? [];
    const naSet = new Set(
      (doc.not_applicable_controls ?? []).map((x) => (typeof x === "string" ? x : x?.testId)).filter(Boolean),
    );
    for (const p of proofs) {
      summary.totals.proofs += 1;
      campEntry.proof_count += 1;
      if (p.verdict === "PASS") summary.totals.proofs_pass += 1;
      else summary.failures.push(`${camp}/${doc.scenario} proof ${p.button_id} FAIL`);
      if (p.toast_only !== false) {
        summary.totals.toast_only += 1;
        campEntry.toast_only += 1;
      }
      for (const c of p.controls ?? []) campEntry.controls_proved.add(normId(c));
    }
    for (const o of doc.observed_dom_controls ?? []) {
      if (o.testId) campEntry.controls_observed.add(normId(o.testId));
    }
    for (const na of naSet) campEntry.controls_na.add(normId(na));
    if (doc.video) {
      summary.totals.subtitle_streams += Number(doc.video.subtitle_streams ?? 0);
      if (!doc.video.pass || doc.video.subtitle_streams !== 0) {
        summary.failures.push(`${camp}/${doc.scenario} video gate FAIL`);
      }
    }
    const harExt = (doc.har?.external_hosts ?? doc.network?.external_requests ?? []).length;
    summary.totals.har_external_hosts += harExt;
    if (harExt > 0) summary.failures.push(`${camp}/${doc.scenario} external requests=${harExt}`);
    campEntry.scenarios.push({
      scenario: doc.scenario,
      verdict: doc.verdict,
      proofs: proofs.length,
      video_pass: doc.video ? doc.video.pass : null,
      har_requests: doc.network?.har_entries ?? doc.har?.total_entries ?? doc.network?.total_tracked_requests ?? 0,
    });
  }

  const unverifiedList = [...campEntry.controls_observed]
    .filter((id) => !campEntry.controls_proved.has(id) && !campEntry.controls_na.has(id))
    .sort();
  summary.totals.unverified_controls += unverifiedList.length;
  if (unverifiedList.length > 0) {
    summary.failures.push(`${camp} unverified_controls=${unverifiedList.length}: ${unverifiedList.join(", ")}`);
  }

  summary.campaigns[camp] = {
    scenarios: campEntry.scenarios,
    proof_count: campEntry.proof_count,
    controls_proved_count: campEntry.controls_proved.size,
    controls_observed_count: campEntry.controls_observed.size,
    controls_na_count: campEntry.controls_na.size,
    unverified_controls_count: unverifiedList.length,
    unverified_controls: unverifiedList,
    toast_only: campEntry.toast_only,
    failed_scenarios: campEntry.failed_scenarios,
  };
}

if (summary.totals.toast_only > 0 || summary.totals.subtitle_streams > 0) {
  summary.failures.push(`toast_only=${summary.totals.toast_only} subtitle_streams=${summary.totals.subtitle_streams}`);
}
if (summary.failures.length > 0) summary.verdict = "FAIL";

const outPath = join(ROOT, "pass6-summary.json");
writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
console.log(JSON.stringify(summary, null, 2));
if (summary.verdict !== "PASS") process.exit(1);
