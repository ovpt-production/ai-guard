"""Offline branch tests against the checked-out AI-Guard Rust code: activite.

Run from repository root with a prebuilt target/debug/deps (or set
M338_DEPS to your equivalent locked dependency directory). RUSTC may point
to an explicit rustc. Set M338_LLVM to the installed LLVM tools directory
and M338_REPORT to an existing empty directory for optional branch reports.

Projection contract: source text at every selected span is copied unchanged
with the same UTF-8 bytes, lines and columns. Unused rows are blank. Adapters
only supply data types, parameters, returns, local databases and fixtures.
Coverage excludes any location outside those unchanged spans.
"""
from pathlib import Path
import csv
import hashlib
import json
import os
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DEPS = Path(os.environ.get("M338_DEPS", Path(os.environ.get("CARGO_TARGET_DIR", ROOT/"target"))/"debug/deps")).resolve()
RUSTC = os.environ.get("RUSTC", "rustc")
LLVM = os.environ.get("M338_LLVM")
REPORT = os.environ.get("M338_REPORT")
ranges = {}


def project(work, path, keep, inserts=None):
    raw = (ROOT/path).read_bytes().decode("utf-8").splitlines(keepends=True)
    in_use = {n for a,b in keep for n in range(a,b+1)}
    assert max(in_use) <= len(raw), path
    lines = [text if i in in_use else "\n" for i,text in enumerate(raw,1)]
    for n,text in (inserts or {}).items():
        assert n not in in_use and "\n" not in text
        lines[n-1] = text + "\n"
    dest = work/path
    dest.parent.mkdir(parents=True,exist_ok=True)
    dest.write_bytes("".join(lines).encode("utf-8"))
    projected = dest.read_bytes().decode("utf-8").splitlines(keepends=True)
    assert all(raw[n-1] == projected[n-1] for n in in_use)
    if path not in SUPPORT:
        ranges[path] = keep


SUPPORT = ['src/redaction.rs']
DEPS_NEEDED = ['anyhow', 'chrono', 'hex', 'regex', 'serde', 'serde_json', 'sha2', 'tempfile', 'uuid', 'tokio']
SPANS = {'src/model.rs': [(1, 2), (19, 61), (106, 195)],
 'src/adapters.rs': [(1, 486)],
 'src/adapters/claude.rs': [(1, 304)],
 'src/adapters/codex.rs': [(1, 316)],
 'src/adapters/hooks.rs': [(1, 268)],
 'src/redaction.rs': [(1, 369)],
 'src/provider_activity/collector.rs': [(1, 808)],
 'src/provider_activity/spool.rs': [(10, 106), (116, 116), (125, 134), (160, 221), (223, 385)],
 'src/provider_activity/hooks.rs': [(1, 165)],
 'src/provider_activity/stdout.rs': [(1, 284)],
 'src/activity_channel/wire.rs': [(108, 176)]}
ADAPTERS = {'src/provider_activity/spool.rs': {9: 'use crate::model::Event;',
                                    124: 'pub fn fixture(file:File,session:Uuid)->Result<Self>{',
                                    159: 'pub fn load_fixture(mut '
                                         'file:File,session:Uuid)->Result<(Self,SpoolRecovery)>{'},
 'src/activity_channel/wire.rs': {107: 'use serde::{Deserialize,Serialize};'},
 'src/adapters.rs': {487: 'pub fn data_limit()->usize{MAX_DATA_BYTES}'}}
MODULES = {'src/root.rs': 'pub mod model;pub mod adapters;pub mod redaction; pub mod activity_channel {pub mod wire;} pub mod '
                'provider_activity {pub mod collector;pub mod spool;pub mod stdout;pub mod hooks;pub fn '
                'file_budget(p:&mut spool::ActivitySpool, '
                'events:Vec<crate::model::Event>,n:u64,l:u64)->anyhow::Result<Option<Vec<u64>>>{p.append_bounded(events,n,l)}}'}

def sources(work):
    for path, spans in SPANS.items():
        project(work, path, spans, ADAPTERS.get(path))
    for path, content in MODULES.items():
        dst = work/path
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(content)


def extern(name):
    libs = list(DEPS.glob("lib"+name+"-*.rlib"))
    manual = os.environ.get("M338_LIB_"+name.upper())
    if manual:
        assert Path(manual).resolve() in libs
        return str(Path(manual).resolve())
    if not libs:
        raise RuntimeError(f"No {name} rlib in {DEPS}")
    # An explicit override is supported for a multi-version cache.
    return str(max(libs, key=lambda p:p.stat().st_mtime_ns))


def measure(work, binary, env):
    prof = work/"m338.profdata"
    subprocess.run([Path(LLVM)/"llvm-profdata","merge","-sparse",
                    *work.glob("*.profraw"),"-o",prof],cwd=work,check=True)
    obj = json.loads(subprocess.check_output([Path(LLVM)/"llvm-cov","export","-skip-functions",
                                              binary,"-instr-profile="+str(prof)],cwd=work))
    target = Path(REPORT)
    assert target.is_dir()
    with (target/"branches.csv").open("w",newline="") as stream:
        writer=csv.writer(stream)
        writer.writerow(["fichier","ligne","col","fin_ligne","fin_col","occ","issue","coups"])
        per_file={}
        for src in obj["data"][0]["files"]:
            p=Path(src["filename"])
            if not p.is_relative_to(work):
                continue
            path=str(p.relative_to(work))
            if path not in ranges:
                continue
            flags = []
            for n,b in enumerate(src["branches"]):
                if not any(a<=b[0] and b[2]<=z for a,z in ranges[path]):
                    continue
                for label,hits in [("vrai",b[4]),("faux",b[5])]:
                    writer.writerow([path,*b[:4],n,label,hits])
                    flags.append(hits>0)
            per_file[path]={"total":len(flags),"covered":sum(flags),
                            "sha256":hashlib.sha256((ROOT/path).read_bytes()).hexdigest(),
                            "ranges":ranges[path]}
    for path, spans in ranges.items():
        per_file.setdefault(path, {"total":0, "covered":0, "sha256":hashlib.sha256((ROOT/path).read_bytes()).hexdigest(), "ranges":spans})
    (target/"mesures.json").write_text(json.dumps(per_file,indent=2)+"\n")
    print("LLVM isolated product locations",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-activite-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work),"SQLITE_TMPDIR":str(work)}
        env["LLVM_PROFILE_FILE"]=str(work/"%m-%p.profraw")
        args=[RUSTC,"--edition=2024","--test",harness,"-L","dependency="+str(DEPS),"-o",binary]
        if LLVM:
            args.extend(["-C","instrument-coverage","-Zcoverage-options=branch"])
            env.update(RUSTC_BOOTSTRAP="1",LLVM_PROFILE_FILE=str(work/"%m-%p.profraw"))
        for dep in DEPS_NEEDED:
            args.extend(["--extern",dep+"="+extern(dep)])
        subprocess.run(args,cwd=work,env=env,check=True)
        status=subprocess.run([binary,"--test-threads=1","--format","pretty"],cwd=work,env=env)
        if LLVM:
            measure(work, binary, env)
        return status.returncode


RUST=r'''
#![allow(dead_code, unused_imports, unused_variables)]
// Inputs are synthetic JSON, never executed. No external service or directory API.
#[path = "src/root.rs"]
mod underlying;
use ActivityChannel::{Hook, Stdout};
use ActivityClient::{ClaudeCode, Codex};
use Admission::{Dropped, Recorded, Unavailable};
use RecordDisposition::{Ignored, Invalid, Mapped, Oversized, Unrecognized};
use activity_channel::wire::EventV1;
use adapters::*;
use model::Event;
use provider_activity::{collector::*, hooks::*, spool::*, stdout::*};
use redaction::Redactor;
use serde_json::{Value, json};
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::{NamedTempFile, tempfile};
pub use underlying::*;
use uuid::Uuid;
fn sid() -> Uuid {
    Uuid::from_u128(123456)
}
fn ctx(client: ActivityClient) -> ActivityContext {
    ActivityContext {
        session: sid(),
        session_id: Some(sid().to_string()),
        project_id: Some("demo".into()),
        sandbox_id: Some("sample".into()),
        agent_id: Some("agent".into()),
        correlation_id: Some("item".into()),
        trace_id: Some("flow".into()),
        worker_id: Some("worker".into()),
        attempt_id: Some("attempt".into()),
        client,
        interactive: false,
        client_version_label: Some("test".into()),
    }
}
fn view() -> AdapterContext {
    AdapterContext {
        session_id: "s".into(),
        project_id: "p".into(),
        sandbox_id: "b".into(),
        agent_id: "a".into(),
        correlation_id: "i".into(),
        trace_id: "t".into(),
    }
}
fn normalizer() -> Redactor {
    Redactor::new(vec![])
}
fn from_spool(s: ActivitySpool, client: ActivityClient, l: ActivityLimits) -> ActivityCollector {
    ActivityCollector::new(s, ctx(client), normalizer(), l).unwrap()
}
fn stream(client: ActivityClient, l: ActivityLimits) -> ActivityCollector {
    from_spool(
        ActivitySpool::fixture(tempfile().unwrap(), sid()).unwrap(),
        client,
        l,
    )
}
fn queue(c: &ActivityCollector) -> Vec<SpooledEvent> {
    c.pending(10_000, usize::MAX)
}
fn names(c: &ActivityCollector) -> Vec<String> {
    queue(c).into_iter().map(|r| r.event.kind).collect()
}
fn ack(c: &ActivityCollector) {
    if let Some(row) = queue(c).last() {
        c.mark_delivered(row.seq).unwrap();
    }
    assert!(queue(c).is_empty());
}
fn readable(c: &ActivityCollector) {
    for row in queue(c) {
        row.event.validate().unwrap();
        assert_eq!(row.event.id, event_id(sid(), row.seq));
        assert_eq!(row.event.session_id, Some(sid().to_string()));
        assert_eq!(row.event.project_id.as_deref(), Some("demo"));
        assert_eq!(
            row.event.timestamp,
            row.event.data["activity"]["received_at"]
        );
    }
}
fn attach_and_drain(c: &ActivityCollector) {
    assert_eq!(c.channel_state(Hook, "attached", None), Recorded);
    ack(c);
    assert_eq!(c.channel_state(Hook, "closed", None), Recorded);
    ack(c);
    c.confirm_hook_drain(&HookPumpOutcome::default()).unwrap();
    assert!(c.summary().unwrap().complete);
}
fn json_line(c: &ActivityCollector, v: Value) -> Admission {
    c.stdout_line(v.to_string().as_bytes())
}
fn body(client: &str, line: Value) -> NormalizedRecord {
    normalize_stdout_record(client, &line.to_string(), &view(), &normalizer())
}
fn hook(client: &str, line: Value) -> NormalizedRecord {
    normalize_hook_record(client, &line.to_string(), &view(), &normalizer())
}
fn native(r: NormalizedRecord, kinds: &[&str]) -> Vec<Value> {
    assert_eq!(r.disposition, Mapped);
    assert_eq!(
        r.events
            .iter()
            .map(|e| e["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        kinds
    );
    for e in &r.events {
        let data: Event = serde_json::from_value(e.clone()).unwrap();
        data.validate().unwrap();
        assert_eq!(data.provenance, "declared");
        assert_eq!(data.coverage, "native");
        assert_eq!(data.session_id.as_deref(), Some("s"));
        assert_eq!(data.trace_id.as_deref(), Some("t"));
    }
    r.events
}
#[test]
fn rd001_retry_of_a_failed_delivery_marker_cannot_be_a_success_without_progress() {
    let disk = NamedTempFile::new().unwrap();
    let mut p = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    p.append(vec![Event::new("activity.observation")]).unwrap();
    drop(p);
    let (mut p, _) = ActivitySpool::load_fixture(File::open(disk.path()).unwrap(), sid()).unwrap();
    assert!(p.mark_delivered(1).is_err());
    assert!(p.failed());
    let retry = p.mark_delivered(1);
    assert!(
        retry.is_err() || p.delivered_through() == 1,
        "retry reports Ok while durable position remains {}",
        p.delivered_through()
    );
}
#[test]
fn rd002_truncated_claude_block_list_must_be_visible_in_terminal_summary() {
    for count in [32, 33] {
        let c = stream(ClaudeCode, ActivityLimits::default());
        assert_eq!(c.channel_state(Stdout, "opened", None), Recorded);
        ack(&c);
        attach_and_drain(&c);
        let blocks = (0..count)
            .map(|i| json!({"type":"text","text":format!("part {i}")}))
            .collect::<Vec<_>>();
        assert_eq!(
            json_line(
                &c,
                json!({"type":"assistant","message":{"id":"message","content":blocks}})
            ),
            Recorded
        );
        let output = queue(&c);
        assert_eq!(output[0].event.data["text"], "part 0");
        assert_eq!(output[31].event.data["text"], "part 31");
        ack(&c);
        assert_eq!(c.channel_state(Stdout, "closed", None), Recorded);
        ack(&c);
        let summary = c.finish().unwrap();
        let persisted = &queue(&c)[0].event.data;
        assert_eq!(persisted["complete"], summary.complete);
        if count == 32 {
            assert!(summary.complete);
            assert_eq!(output.len(), 32);
        } else {
            assert!(
                output.len() == count
                    || !summary.complete
                    || output
                        .iter()
                        .any(|r| r.event.data["adapter_payload_truncated"] == true),
                "{} visible blocks of {count}, complete={}",
                output.len(),
                summary.complete
            );
        }
    }
}
#[test]
fn rd003_incomplete_final_record_must_not_disappear_when_backlog_is_full() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let c = stream(
        Codex,
        ActivityLimits {
            max_backlog_events: 1,
            ..Default::default()
        },
    );
    attach_and_drain(&c);
    let (tap, rx) = stdout_tap();
    let result = rt.block_on(async {
        tap.send(b"{\"type\":\"turn.started\"}\n{\"type\":").await;
        drop(tap);
        pump(c.clone(), rx).await
    });
    assert_eq!(result.lines, 1);
    assert!(result.unterminated_final_record);
    assert!(c.audit_unavailable());
    ack(&c);
    c.channel_state(Stdout, "closed", None);
    ack(&c);
    let summary = c.finish().unwrap();
    assert_eq!(queue(&c)[0].event.data["complete"], summary.complete);
    assert!(
        !summary.complete,
        "the pump saw an unterminated record, summary shows invalid={} and complete=true",
        summary.stdout.unwrap().invalid
    );
}

fn item(phase: &str, v: Value) -> NormalizedRecord {
    body("codex", json!({"type":phase,"item":v}))
}
#[test]
fn rd004_invalid_utf8_capture_and_live_data_should_not_disagree_about_a_message() {
    let mut line =
        br#"{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"a"#.to_vec();
    line.push(0xff);
    line.extend_from_slice(b"b\"}}\n");
    let c = stream(Codex, ActivityLimits::default());
    assert_eq!(c.stdout_line(&line[..line.len() - 1]), Recorded);
    assert!(queue(&c).is_empty());
    assert_eq!(c.summary().unwrap().stdout.unwrap().invalid, 1);
    let retained = parse_redacted_capture("codex", &line, false, &view(), &normalizer());
    assert!(
        retained.events.is_empty(),
        "live invalid but captured text becomes {:?}",
        retained.events[0]["data"]["text"]
    );
}
#[test]
fn rd005_codex_plan_steps_beyond_32_must_be_accounted_for() {
    let items = (0..33)
        .map(|id| json!({"text":format!("step {id}"),"completed":false}))
        .collect::<Vec<_>>();
    let r = native(
        item(
            "item.updated",
            json!({"id":"p","type":"todo_list","items":items}),
        ),
        &["plan.declared"],
    );
    let d = &r[0]["data"];
    let n = d["items"].as_array().unwrap().len();
    assert!(
        n == 33 || d["adapter_payload_truncated"] == true || d["items_truncated"] == true,
        "{n} of 33 visible without truncation marker"
    );
}

fn texts(n: usize) -> Vec<Value> {
    (0..n)
        .map(|i| json!({"type":"text","text":format!("bloc {i}")}))
        .collect()
}
fn as_message(role: &str, content: Vec<Value>) -> Value {
    json!({"type":role,"message":{"id":"b","content":content}})
}
fn claude(content: Vec<Value>) -> Vec<Value> {
    body("claude", as_message("assistant", content)).events
}
fn complete_session(client: ActivityClient, record: Value) -> (ActivitySummary, Vec<SpooledEvent>) {
    let c = stream(client, ActivityLimits::default());
    assert_eq!(c.channel_state(Stdout, "opened", None), Recorded);
    ack(&c);
    attach_and_drain(&c);
    assert_eq!(json_line(&c, record), Recorded);
    let captured = queue(&c);
    ack(&c);
    assert_eq!(c.channel_state(Stdout, "closed", None), Recorded);
    ack(&c);
    let summary = c.finish().unwrap();
    let receipt = &queue(&c)[0].event.data;
    assert_eq!(receipt["complete"], summary.complete);
    assert_eq!(
        receipt["stdout"]["dropped"],
        summary.stdout.as_ref().unwrap().dropped
    );
    (summary, captured)
}
#[test]
fn the_33rd_block_reports_the_exact_number_of_omitted_events_not_the_number_of_blocks() {
    let mut extra = vec![
        json!({"type":"text","text":"fin"}),
        json!({"type":"text","text":""}),
        json!({"type":"text"}),
        json!({"type":"thinking","thinking":"sample"}),
        json!({"type":"thinking"}),
        json!({"type":"redacted_thinking"}),
        json!({"type":"tool_use","id":"a","name":"Task","input":{}}),
        json!({"type":"tool_use","id":"b","name":"Read","input":{}}),
        json!({"type":"tool_use","id":"c","name":"Task","input":[]}),
        json!({"type":"tool_result","tool_use_id":"a"}),
        json!({"type":"other"}),
        json!(null),
    ];
    let count = claude(extra.clone()).len();
    assert_eq!(count, 6);
    let mut blocks = texts(32);
    blocks.append(&mut extra);
    let (summary, events) = complete_session(ClaudeCode, as_message("assistant", blocks));
    assert_eq!(events.len(), 32);
    assert!(
        events[..31]
            .iter()
            .all(|e| e.event.data.get("omitted_events").is_none())
    );
    assert_eq!(events[31].event.data["omitted_events"], count);
    assert_eq!(events[31].event.data["adapter_payload_truncated"], true);
    let t = summary.stdout.unwrap();
    assert_eq!((t.records, t.mapped, t.events, t.dropped), (1, 1, 32, 6));
    assert!(!summary.complete);
}
#[test]
fn a_double_event_split_at_the_retained_boundary_drops_exactly_one() {
    for count in [29, 30, 31, 32] {
        let mut blocks = texts(count);
        blocks.push(json!({"type":"tool_use","id":"a","name":"Agent","input":{}}));
        let (summary, events) = complete_session(ClaudeCode, as_message("assistant", blocks));
        let expected = (count + 2).saturating_sub(32);
        assert_eq!(events.len() + expected, count + 2);
        assert_eq!(summary.stdout.unwrap().dropped, expected as u64);
        assert_eq!(summary.complete, expected == 0);
        if count == 31 {
            assert_eq!(events.last().unwrap().event.kind, "tool.requested");
        }
        if count == 30 {
            assert_eq!(events.last().unwrap().event.kind, "delegation.declared");
        }
    }
}
#[test]
fn only_user_results_with_a_reference_are_counted_beyond_the_boundary() {
    let mut blocks = texts(32);
    blocks.extend([
        json!({"type":"tool_result","tool_use_id":"x"}),
        json!({"type":"tool_result","tool_use_id":""}),
        json!({"type":"thinking","thinking":"not projected"}),
        json!({"type":"redacted_thinking"}),
        json!({"type":"tool_use","id":"a","name":"Agent","input":{}}),
    ]);
    let (s, q) = complete_session(ClaudeCode, as_message("user", blocks));
    assert_eq!(q[31].event.data["omitted_events"], 1);
    assert_eq!(s.stdout.unwrap().dropped, 1);
}
#[test]
fn a_nonprojectable_tail_never_claims_missing_events() {
    let mut b = texts(32);
    b.extend([
        json!({"type":"text","text":""}),
        json!({"unknown":1}),
        json!({"type":"tool_result"}),
    ]);
    let (s, q) = complete_session(ClaudeCode, as_message("assistant", b));
    assert_eq!(q.len(), 32);
    assert!(q[31].event.data.get("omitted_events").is_none());
    assert!(s.complete);
}
#[test]
fn the_codex_plan_limit_counts_only_steps_with_a_title_and_a_boolean() {
    for n in [31, 32, 33, 40] {
        let mut input = (0..n)
            .map(|i| json!({"text":format!("step {i}"),"completed":i%2==0}))
            .collect::<Vec<_>>();
        input.insert(0, json!({"completed":true}));
        input.insert(5, json!({"text":"x","completed":1}));
        input.insert(32, json!({"text":"","completed":false}));
        let result = item(
            "item.updated",
            json!({"id":"p","type":"todo_list","items":input}),
        );
        assert_eq!(result.events.len(), 1);
        let d = &result.events[0]["data"];
        assert_eq!(d["items"].as_array().unwrap().len(), n.min(32));
        assert_eq!(d["items_truncated"] == true, n > 32);
        assert_eq!(d["adapter_payload_truncated"] == true, n > 32);
        assert_eq!(d["items"][30]["text"], "step 30");
        assert_eq!(d["items"][30]["completed"], true);
    }
}
#[test]
fn mixed_newlines_and_an_undecodable_middle_record_leave_both_neighbors_intact() {
    let mut raw =
        br#"{"type":"item.completed","item":{"type":"agent_message","id":"a","text":"A"}}"#
            .to_vec();
    raw.extend_from_slice(b"\r\n\xff\n\n");
    raw.extend_from_slice(
        br#"{"type":"item.completed","item":{"type":"agent_message","id":"b","text":"B"}}"#,
    );
    for (final_break, short, expected) in [(true, true, 2), (false, true, 1), (false, false, 2)] {
        let mut input = raw.clone();
        if final_break {
            input.extend_from_slice(b"\r\n");
        }
        let r = parse_redacted_capture("codex", &input, short, &view(), &normalizer());
        assert_eq!(r.events.len(), expected);
        assert_eq!(r.events[0]["data"]["text"], "A");
        if expected == 2 {
            assert_eq!(r.events[1]["data"]["text"], "B");
        }
        assert_eq!(r.unterminated_final_line_omitted, !final_break && short);
    }
    for bytes in [&b""[..], &b"\n"[..], &b"\r\n"[..], &b"\xff"[..]] {
        let r = parse_redacted_capture("codex", bytes, false, &view(), &normalizer());
        assert!(r.events.is_empty());
    }
}
#[test]
fn a_full_backlog_counts_the_unretryable_tail_but_does_not_double_count_a_retried_record() {
    let c = stream(
        Codex,
        ActivityLimits {
            max_backlog_events: 1,
            ..Default::default()
        },
    );
    attach_and_drain(&c);
    assert_eq!(json_line(&c, json!({"type":"turn.started"})), Recorded);
    assert_eq!(c.stdout_unframed("oversized_record"), Unavailable);
    assert_eq!(c.stdout_unframed("unterminated_final_record"), Unavailable);
    let partial = c.summary().unwrap().stdout.unwrap();
    assert_eq!(
        (partial.records, partial.invalid, partial.oversized),
        (2, 1, 0)
    );
    ack(&c);
    assert_eq!(c.stdout_unframed("oversized_record"), Recorded);
    ack(&c);
    let final_counts = c.finish().unwrap().stdout.unwrap();
    assert_eq!(
        (
            final_counts.records,
            final_counts.invalid,
            final_counts.oversized
        ),
        (3, 1, 1)
    );
}
#[test]
fn a_durable_delivery_marker_can_be_repeated_without_an_extra_file_record() {
    let disk = NamedTempFile::new().unwrap();
    let mut spool = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    spool.append(vec![Event::new("activity.sample")]).unwrap();
    spool.mark_delivered(1).unwrap();
    let bytes = disk.as_file().metadata().unwrap().len();
    spool.mark_delivered(1).unwrap();
    assert_eq!(disk.as_file().metadata().unwrap().len(), bytes);
    assert!(spool.mark_delivered(2).is_err());
    drop(spool);
    let (_, r) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!(
        (r.events, r.delivered_through, r.torn_tail_bytes),
        (1, 1, 0)
    );
}
#[test]
fn f004_the_omission_notice_must_be_inside_the_same_json_budget_as_the_last_message() {
    let mut blocks = texts(31);
    blocks.push(json!({"type":"text","text":"a".repeat(8190)}));
    let full = |blocks: &Vec<Value>| {
        let input = json!({"type":"assistant","message":{"id":"m".repeat(4000),"content":blocks}});
        let output = body("claude", input);
        assert_eq!(output.events.len(), 32);
        output.events[31]["data"].clone()
    };
    let before = full(&blocks);
    let n = before.to_string().len();
    assert!(n <= data_limit());
    blocks.push(json!({"type":"text","text":"fin"}));
    let after = full(&blocks);
    assert_eq!(after["omitted_events"], 1);
    let m = after.to_string().len();
    assert!(
        m <= data_limit(),
        "without omission {n} bytes, after omitted_events {m} bytes, limit {}",
        data_limit()
    );
}

#[test]
fn a_shorter_message_and_metadata_fit_the_json_budget_after_omission() {
    let mut parts = texts(31);
    parts.push(json!({"type":"text","text":"a".repeat(8190)}));
    parts.push(json!({"type":"text","text":"fin"}));
    let msg = json!({"type":"assistant","message":{"id":"m".repeat(3968),"content":parts}});
    let result = body("claude", msg);
    let last = &result.events.last().unwrap()["data"];
    assert_eq!(last["omitted_events"], 1);
    assert_eq!(last.to_string().len(), data_limit());
}
'''

if __name__ == '__main__':
    sys.exit(main())
