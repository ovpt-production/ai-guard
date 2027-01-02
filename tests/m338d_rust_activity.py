"""Offline branch tests against the checked-out AI-Guard Rust code: activity.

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
 'src/provider_activity/forwarder.rs': [(1, 29), (34, 165), (184, 432)],
 'src/activity_channel/wire.rs': [(108, 176)]}
ADAPTERS = {'src/provider_activity/spool.rs': {9: 'use crate::model::Event;',
                                    124: 'pub fn fixture(file:File,session:Uuid)->Result<Self>{',
                                    159: 'pub fn load_fixture(mut '
                                         'file:File,session:Uuid)->Result<(Self,SpoolRecovery)>{'},
 'src/activity_channel/wire.rs': {107: 'use serde::{Deserialize,Serialize};'}}
MODULES = {'src/root.rs': 'pub mod model;pub mod adapters;pub mod redaction; pub mod activity_channel {pub mod wire;} '
                'pub mod provider_activity {pub mod collector;pub mod spool;pub mod stdout;pub mod hooks;pub '
                'mod forwarder;pub fn file_budget(p:&mut spool::ActivitySpool, '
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
    print("LLVM business conditions (isolated):",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338d-rust-activity-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work)}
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
use provider_activity::{collector::*, forwarder::*, hooks::*, spool::*, stdout::*};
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
fn bounds_validate_both_budgets_independently() {
    let base = ActivityLimits::default();
    let high = ActivityLimits {
        max_events: 5000,
        max_bytes: 8388608,
        max_backlog_events: 5000,
        max_backlog_bytes: 8388608,
    };
    let low = ActivityLimits {
        max_events: 1,
        max_bytes: 65536,
        max_backlog_events: 1,
        max_backlog_bytes: 65536,
    };
    for valid in [base, high, low] {
        valid.validate().unwrap();
    }
    for invalid in [
        ActivityLimits {
            max_events: 0,
            ..low
        },
        ActivityLimits {
            max_events: 5001,
            ..high
        },
        ActivityLimits {
            max_bytes: 65535,
            ..low
        },
        ActivityLimits {
            max_bytes: 8388609,
            ..high
        },
        ActivityLimits {
            max_backlog_events: 0,
            ..low
        },
        ActivityLimits {
            max_backlog_events: 2,
            ..low
        },
        ActivityLimits {
            max_backlog_bytes: 65535,
            ..low
        },
        ActivityLimits {
            max_backlog_bytes: 65537,
            ..low
        },
    ] {
        assert!(invalid.validate().is_err());
    }
}
#[test]
fn split_json_at_every_boundary_including_an_emoji_and_a_blank_line() {
    let bytes = "résumé📚\n\nfin\n".as_bytes();
    for point in 0..=bytes.len() {
        let mut f = LineFramer::default();
        let mut result = f.push(&bytes[..point]);
        result.extend(f.push(&bytes[point..]));
        assert!(!f.unterminated());
        assert_eq!(
            result
                .into_iter()
                .map(|v| match v {
                    Framed::Line(x) => String::from_utf8(x).unwrap(),
                    Framed::Oversized => panic!(),
                })
                .collect::<Vec<_>>(),
            ["résumé📚", "", "fin"]
        );
    }
    let mut f = LineFramer::default();
    assert!(f.push(b"tail").is_empty());
    assert!(f.unterminated());
}
#[test]
fn long_lines_report_exactly_one_loss_without_splicing_adjacent_records() {
    for n in [MAX_LINE_BYTES - 1, MAX_LINE_BYTES, MAX_LINE_BYTES + 1] {
        let mut bytes = vec![b'a'; n];
        bytes.extend_from_slice(b"\nok\n");
        for cut in [0, 1, 7, n - 1, n, n + 1] {
            let mut f = LineFramer::default();
            let mut output = f.push(&bytes[..cut]);
            output.extend(f.push(&bytes[cut..]));
            assert_eq!(output.len(), 2);
            match &output[0] {
                Framed::Line(line) => {
                    assert!(n <= MAX_LINE_BYTES);
                    assert_eq!(line.len(), n);
                }
                Framed::Oversized => assert_eq!(n, MAX_LINE_BYTES + 1),
            }
            assert!(matches!(&output[1],Framed::Line(line) if line==b"ok"));
            assert!(!f.unterminated());
        }
    }
    let mut f = LineFramer::default();
    assert!(matches!(
        f.push(&vec![b'z'; MAX_LINE_BYTES + 1])[..],
        [Framed::Oversized]
    ));
    assert!(f.push(b"more").is_empty());
    assert!(f.push(b"again\n").is_empty());
    assert!(!f.unterminated());
}
#[test]
fn normalized_capture_omits_only_an_unfinished_record() {
    let line = br#"{"type":"turn.started"}"#;
    let mut joined = line.to_vec();
    joined.push(b'\n');
    joined.extend(line);
    for (bytes, short, n, omitted) in [
        (&[][..], true, 0, false),
        (&line[..], false, 1, false),
        (&line[..], true, 0, true),
        (&joined[..], true, 1, true),
        (&joined[..], false, 2, false),
        (&joined[..line.len() + 1], true, 1, false),
    ] {
        let r = parse_redacted_capture("codex", bytes, short, &view(), &normalizer());
        assert_eq!(
            (r.events.len(), r.unterminated_final_line_omitted),
            (n, omitted)
        );
        for e in r.events {
            assert_eq!(e["data"]["state"], "turn.started");
        }
    }
    let mut bulk = Vec::new();
    for _ in 0..501 {
        bulk.extend(line);
        bulk.push(b'\n');
    }
    let captured = parse_redacted_capture("codex", &bulk, false, &view(), &normalizer());
    assert_eq!(captured.events.len(), 500);
    assert!(!captured.unterminated_final_line_omitted);
}
#[test]
fn utf16_and_json_escape_costs_preserve_complete_characters() {
    for text in [
        "é".repeat(4095),
        "🍎".repeat(2048),
        "\n".repeat(4096),
        "\\\"".repeat(2100),
        "ab\t".repeat(2048),
        "\u{1}".repeat(1366),
    ] {
        let response = native(
            body("claude", json!({"type":"user","message":{"content":text}})),
            &["message.declared"],
        );
        let data = &response[0]["data"];
        let got = data["text"].as_str().unwrap();
        assert!(text.starts_with(got));
        assert_eq!(data["text_truncated"], got.len() < text.len());
        assert!(serde_json::to_string(got).unwrap().len() <= MAX_MESSAGE_BYTES);
        if let Some(ch) = text[got.len()..].chars().next() {
            assert!(
                serde_json::to_string(&format!("{got}{ch}")).unwrap().len() > MAX_MESSAGE_BYTES
            );
        }
    }
}
#[test]
fn exact_usage_fields_are_provider_reports_not_measured_costs() {
    let counts = json!({"input_tokens":9007199254740993_u64,"cached_input_tokens":3,"output_tokens":5,"cache_creation_input_tokens":4,"cache_read_input_tokens":0,"reasoning_output_tokens":12,"cache_write_input_tokens":9});
    for (client, message, scope) in [
        (
            "codex",
            json!({"type":"turn.completed","usage":counts}),
            "provider-turn",
        ),
        (
            "claude-code",
            json!({"type":"result","subtype":"success","num_turns":3,"duration_ms":9,"usage":counts}),
            "provider-result",
        ),
    ] {
        let result = native(
            body(client, message),
            &["session.declared", "usage.reported"],
        );
        assert_eq!(result[1]["data"]["usage"], counts);
        assert_eq!(result[1]["data"]["scope"], scope);
        assert_eq!(result[1]["provenance"], "declared");
        assert!(result[1]["data"].get("amount").is_none());
    }
    let bad = json!({"input_tokens":-1,"output_tokens":"3","unknown":30});
    assert_eq!(
        native(
            body("codex", json!({"type":"turn.completed","usage":bad})),
            &["session.declared"]
        )[0]["data"]["state"],
        "turn.completed"
    );
    assert_eq!(
        native(
            body(
                "claude",
                json!({"type":"result","subtype":"error","is_error":true,"usage":bad})
            ),
            &["session.declared"]
        )[0]["data"]["is_error"],
        true
    );
}
#[test]
fn codex_lifecycle_keeps_only_final_messages_and_reports_provider_loss() {
    let c = stream(Codex, ActivityLimits::default());
    assert_eq!(c.channel_state(Stdout, "opened", None), Recorded);
    for r in [
        json!({"type":"thread.started","thread_id":"t"}),
        json!({"type":"turn.started"}),
        json!({"type":"item.started","item":{"id":"a","type":"agent_message"}}),
        json!({"type":"item.completed","item":{"id":"a","type":"agent_message","text":"Bonjour"}}),
        json!({"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}),
    ] {
        assert_eq!(json_line(&c, r), Recorded);
    }
    assert_eq!(
        names(&c),
        [
            "activity.channel",
            "session.declared",
            "agent.declared",
            "session.declared",
            "message.declared",
            "session.declared",
            "usage.reported"
        ]
    );
    readable(&c);
    let rows = queue(&c);
    assert_eq!(rows[1].event.data["activity"]["record_seq"], 1);
    assert_eq!(rows[4].event.data["activity"]["record_seq"], 4);
    assert_eq!(rows[4].event.data["text"], "Bonjour");
    assert_eq!(
        rows[5].event.data["activity"]["record_seq"],
        rows[6].event.data["activity"]["record_seq"]
    );
    ack(&c);
    attach_and_drain(&c);
    let v = c.summary().unwrap().stdout.unwrap();
    assert_eq!((v.records, v.mapped, v.ignored, v.events), (5, 4, 1, 6));
    assert_eq!(
        json_line(
            &c,
            json!({"type":"error","message":"in-process app-server event stream lagged. 2 missing"})
        ),
        Recorded
    );
    assert_eq!(queue(&c)[0].event.data["provider_reported_loss"], true);
    ack(&c);
    let v = c.finish().unwrap();
    assert!(!v.complete);
    assert_eq!(v.stdout.unwrap().declared_losses, 1);
}
#[test]
fn chronological_claims_survive_closing_reopening_and_resuming_the_file() {
    let disk = NamedTempFile::new().unwrap();
    let p = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    let c = from_spool(p, Codex, ActivityLimits::default());
    json_line(&c, json!({"type":"thread.started","thread_id":"a"}));
    json_line(
        &c,
        json!({"type":"turn.completed","usage":{"input_tokens":7}}),
    );
    let rows = queue(&c);
    assert_eq!(rows.len(), 4);
    let bytes: u64 = rows.iter().map(|r| r.bytes as u64).sum();
    assert_eq!(disk.as_file().metadata().unwrap().len(), bytes);
    let cap = rows[0].bytes + rows[1].bytes;
    assert_eq!(c.pending(0, usize::MAX).len(), 0);
    assert_eq!(c.pending(1, 0).len(), 1);
    assert_eq!(c.pending(3, cap - 1).len(), 1);
    assert_eq!(c.pending(3, cap).len(), 2);
    assert!(c.mark_delivered(5).is_err());
    c.mark_delivered(2).unwrap();
    let file_size = disk.as_file().metadata().unwrap().len();
    assert!(file_size > bytes);
    c.mark_delivered(2).unwrap();
    assert_eq!(disk.as_file().metadata().unwrap().len(), file_size);
    assert!(c.mark_delivered(1).is_err());
    drop(c);
    let (mut p, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!(
        info,
        SpoolRecovery {
            events: 4,
            delivered_through: 2,
            torn_tail_bytes: 0
        }
    );
    assert_eq!(p.backlog(), (2, (rows[2].bytes + rows[3].bytes) as u64));
    let restored = p.pending(10, usize::MAX);
    assert_eq!(
        restored
            .iter()
            .map(|r| r.event.id.clone())
            .collect::<Vec<_>>(),
        rows[2..]
            .iter()
            .map(|r| r.event.id.clone())
            .collect::<Vec<_>>()
    );
    for (actual, expected) in restored.iter().zip(&rows[2..]) {
        assert_eq!(
            serde_json::to_value(&actual.event).unwrap(),
            serde_json::to_value(&expected.event).unwrap()
        );
    }
    p.mark_delivered(4).unwrap();
    let next = p.append(vec![Event::new("activity.example")]).unwrap();
    assert_eq!(next, [5]);
    drop(p);
    let (p, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!(info.events, 5);
    assert_eq!(info.delivered_through, 4);
    assert_eq!(p.pending(1, 1)[0].seq, 5);
}
#[test]
fn interrupted_file_replays_only_the_durable_prefix_and_records_one_gap() {
    let disk = NamedTempFile::new().unwrap();
    let mut p = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    p.append(vec![Event::new("activity.begin")]).unwrap();
    drop(p);
    let mut tail = OpenOptions::new().append(true).open(disk.path()).unwrap();
    tail.write_all(b"{\"v\":1").unwrap();
    drop(tail);
    let (p, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!((info.events, info.torn_tail_bytes), (1, 6));
    let c = from_spool(p, Codex, ActivityLimits::default());
    c.ensure_replay_coverage().unwrap();
    c.ensure_replay_coverage().unwrap();
    assert_eq!(names(&c), ["activity.begin", "activity.coverage"]);
    assert_eq!(queue(&c)[1].event.coverage, "partial");
    assert_eq!(queue(&c)[1].event.data["complete"], false);
    assert_eq!(
        queue(&c)[1].event.data["reason"],
        "activity_finalization_unconfirmed"
    );
    assert!(c.finish().is_err());
    drop(c);
    let (p, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!((info.events, info.torn_tail_bytes), (2, 0));
    let c = from_spool(p, Codex, ActivityLimits::default());
    let id = queue(&c)[1].event.id.clone();
    c.ensure_replay_coverage().unwrap();
    assert_eq!(queue(&c)[1].event.id, id);
    assert_eq!(queue(&c).len(), 2);
}
#[test]
fn budget_exhaustion_and_terminal_coverage_consume_one_reserved_record_each() {
    let disk = NamedTempFile::new().unwrap();
    let l = ActivityLimits {
        max_events: 2,
        max_backlog_events: 2,
        ..Default::default()
    };
    let c = from_spool(
        ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap(),
        Codex,
        l,
    );
    assert_eq!(
        json_line(&c, json!({"type":"thread.started","thread_id":"t"})),
        Recorded
    );
    assert!(c.audit_unavailable());
    assert_eq!(json_line(&c, json!({"type":"turn.started"})), Unavailable);
    assert_eq!(c.stdout_unframed("oversized_record"), Unavailable);
    assert_eq!(
        c.hook(r#"{"hook_event_name":"SessionEnd"}"#, false),
        Unavailable
    );
    assert_eq!(c.declared_hook_loss(3, "late"), Unavailable);
    assert_eq!(c.channel_state(Hook, "sequence_gap", None), Unavailable);
    assert_eq!(c.channel_state(Stdout, "sequence_gap", None), Unavailable);
    ack(&c);
    assert_eq!(json_line(&c, json!({"type":"turn.started"})), Dropped);
    assert_eq!(
        queue(&c)[0].event.data["reason"],
        "session_budget_exhausted"
    );
    assert_eq!(c.declared_hook_loss(2, "late"), Dropped);
    assert_eq!(c.channel_state(Hook, "sequence_gap", None), Dropped);
    assert_eq!(c.channel_state(Stdout, "sequence_gap", None), Dropped);
    assert_eq!(c.stdout_unframed("oversized_record"), Dropped);
    assert_eq!(c.stdout_unframed("unterminated_final_record"), Dropped);
    assert_eq!(
        c.hook(r#"{"hook_event_name":"SessionEnd"}"#, false),
        Dropped
    );
    assert_eq!(c.channel_state(Hook, "closed", None), Dropped);
    let summary = c.finish().unwrap();
    let twice = c.finish().unwrap();
    assert_eq!(
        serde_json::to_value(&summary).unwrap(),
        serde_json::to_value(twice).unwrap()
    );
    assert!(summary.budget_exhausted);
    assert!(!summary.complete);
    assert_eq!(summary.spooled_events, 3);
    assert_eq!(
        (
            summary.hook.refused,
            summary.hook.dropped,
            summary.hook.declared_losses
        ),
        (3, 1, 5)
    );
    let o = summary.stdout.unwrap();
    assert_eq!((o.invalid, o.oversized, o.dropped), (1, 1, 1));
    assert_eq!(names(&c), ["activity.loss", "activity.coverage"]);
    drop(c);
    let (p, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!((info.events, info.delivered_through), (4, 2));
    let recovered = from_spool(p, Codex, ActivityLimits::default());
    assert!(recovered.summary().unwrap().budget_exhausted);
    assert!(recovered.finish().is_err());
}
#[test]
fn byte_limit_uses_encoded_size_and_file_errors_do_not_commit_partial_records() {
    let disk = NamedTempFile::new().unwrap();
    let mut p = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert!(p.is_empty());
    assert!(p.append(vec![]).unwrap().is_empty());
    let mut event = Event::new("activity.observation");
    event.data = json!({"payload":"texte".repeat(820)});
    let mut eq = ActivitySpool::fixture(tempfile().unwrap(), sid()).unwrap();
    eq.append(vec![event.clone(), event.clone()]).unwrap();
    let bytes = eq.bytes();
    assert_eq!(
        provider_activity::file_budget(&mut p, vec![event.clone(), event.clone()], 2, bytes - 1)
            .unwrap(),
        None
    );
    assert!(p.is_empty());
    assert_eq!(disk.as_file().metadata().unwrap().len(), 0);
    assert_eq!(
        provider_activity::file_budget(&mut p, vec![event.clone(), event.clone()], 2, bytes)
            .unwrap(),
        Some(vec![1, 2])
    );
    assert_eq!(p.bytes(), bytes);
    let mut huge = event.clone();
    huge.data = json!({"extra":"x".repeat(262145)});
    assert!(p.append(vec![huge]).is_err());
    assert_eq!(p.bytes(), bytes);
    assert_eq!(p.len(), 2);
    drop(p);
    let (mut readonly, _) =
        ActivitySpool::load_fixture(File::open(disk.path()).unwrap(), sid()).unwrap();
    assert!(readonly.mark_delivered(1).is_err());
    assert!(readonly.failed());
    assert_eq!(readonly.delivered_through(), 0);
    let (mut read_again, _) =
        ActivitySpool::load_fixture(File::open(disk.path()).unwrap(), sid()).unwrap();
    assert!(read_again.append(vec![event]).is_err());
    assert!(read_again.failed());
    assert_eq!(read_again.len(), 2);
    let (fresh, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!((info.events, info.delivered_through), (2, 0));
    assert_eq!(fresh.bytes(), bytes);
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

#[test]
fn claude_projected_tool_and_result_pairs_retain_ids_descriptions_and_order() {
    let request = json!({"type":"assistant","session_id":"as1","agent_id":"aa1","parent_tool_use_id":"parent","uuid":"u","message":{"id":"m1","content":[
 {"type":"text","text":"entrée"},{"type":"tool_use","id":"a","name":"Agent","input":{"description":"résumé","prompt":"analyser","subagent_type":"reading"}},
 {"type":"tool_use","id":"b","name":"lookup","input":{"command":"report"}},
 {"type":"text","text":""},{"type":"tool_use","name":"Agent","input":{}},{"type":"text","text":"sortie"}]}});
    let events = native(
        body("claude", request),
        &[
            "message.declared",
            "tool.requested",
            "delegation.declared",
            "tool.requested",
            "message.declared",
        ],
    );
    for row in &events {
        let d = &row["data"];
        assert_eq!(d["provider_session_id"], "as1");
        assert_eq!(d["provider_agent_id"], "aa1");
        assert_eq!(d["provider_parent_tool_use_id"], "parent");
        assert_eq!(d["provider_message_id"], "m1");
        assert_eq!(d["provider_uuid"], "u");
    }
    assert_eq!(events[0]["data"]["text"], "entrée");
    assert_eq!(events[4]["data"]["text"], "sortie");
    assert_eq!(
        events[1]["data"]["provider_tool_use_id"],
        events[2]["data"]["provider_tool_use_id"]
    );
    assert_eq!(events[2]["data"]["agent_type"], "reading");
    assert_eq!(events[2]["data"]["description"], "résumé");
    assert_eq!(events[2]["data"]["prompt"], "analyser");
    assert_eq!(events[2]["data"]["prompt_truncated"], false);
    assert_eq!(events[3]["data"]["command_text"], "report");
    let completed = native(
        body(
            "claude-code",
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b","content":{"ok":true},"is_error":false},{"type":"tool_result"},{"type":"tool_result","tool_use_id":"a"}]}}),
        ),
        &["tool.result", "tool.result"],
    );
    assert_eq!(
        completed[0]["result"],
        json!({"content":{"ok":true},"is_error":false})
    );
    assert_eq!(completed[1]["result"], json!({}));
    assert_eq!(completed[0]["data"]["provider_tool_use_id"], "b");
}
#[test]
fn claude_retry_visible_error_and_missing_fields_are_distinguishable() {
    let api = json!({"type":"assistant","is_api_error_message":true,"api_error":"delayed","message":{"content":"Réessayer"}});
    let r = native(body("claude", api), &["message.declared"]);
    assert_eq!(r[0]["data"]["api_error"], "delayed");
    assert_eq!(r[0]["data"]["api_error_message"], true);
    let start = native(
        body(
            "claude",
            json!({"type":"system","subtype":"init","session_id":"a","model":"claude-haiku-5-5","cwd":"atelier"}),
        ),
        &["session.declared", "agent.declared"],
    );
    assert_eq!(start[1]["data"]["model"], "claude-haiku-5-5");
    assert_eq!(start[0]["data"]["declared_cwd"], "atelier");
    for (kind, field, v) in [
        ("api_retry", "retry_delay_ms", json!(250)),
        ("compact_boundary", "pre_tokens", json!(256)),
    ] {
        let event = native(
            body(
                "claude",
                json!({"type":"system","subtype":kind,"retry_delay_ms":250,"attempt":2,"compact_metadata":{"trigger":"usage","pre_tokens":256}}),
            ),
            &["session.declared"],
        );
        assert_eq!(event[0]["data"][field], v);
    }
    for (line, status) in [
        (
            json!({"type":"system","subtype":"compact_boundary"}),
            Mapped,
        ),
        (json!({"type":"system","subtype":"init"}), Unrecognized),
        (json!({"type":"system","subtype":"other"}), Ignored),
        (json!({"type":"system"}), Unrecognized),
        (json!({"type":"assistant"}), Unrecognized),
        (json!({"type":"user","message":{"content":""}}), Ignored),
        (json!({"type":"user","message":{"content":[]}}), Ignored),
        (json!({"type":"user","message":{"content":5}}), Unrecognized),
        (json!({"type":"stream_event"}), Ignored),
        (json!({"type":"result"}), Unrecognized),
        (json!({"type":"other"}), Unrecognized),
    ] {
        assert_eq!(body("claude", line).disposition, status);
    }
}
fn item(phase: &str, v: Value) -> NormalizedRecord {
    body("codex", json!({"type":phase,"item":v}))
}
#[test]
fn codex_plan_file_change_and_launch_phases_have_specific_data() {
    let files = native(
        item(
            "item.completed",
            json!({"id":"p","type":"file_change","changes":[{"kind":"update","path":"café"},{"kind":"skip","path":"ignored"},{"kind":"add","path":"b"},{"kind":"delete","path":"a"}]}),
        ),
        &["file.declared"],
    );
    assert_eq!(
        files[0]["data"]["changes"],
        json!([{"kind":"update","path":"café"},{"kind":"add","path":"b"},{"kind":"delete","path":"a"}])
    );
    let plan = native(
        item(
            "item.updated",
            json!({"id":"p","type":"todo_list","items":[{"text":"save","completed":false},{"text":"absent"},{"text":"load","completed":true}]}),
        ),
        &["plan.declared"],
    );
    assert_eq!(
        plan[0]["data"]["items"],
        json!([{"text":"save","completed":false},{"text":"load","completed":true}])
    );
    for (phase, kind) in [
        ("item.started", "tool.requested"),
        ("item.completed", "tool.result"),
    ] {
        let result = native(
            item(
                phase,
                json!({"id":"k","type":"command_execution","command":"report","status":"failed","exit_code":2,"aggregated_output":"rien"}),
            ),
            &[kind],
        );
        assert_eq!(result[0]["data"]["command_text"], "report");
        if phase == "item.started" {
            assert_eq!(result[0]["result"], Value::Null);
        } else {
            assert_eq!(result[0]["result"], json!({"output":"rien","exit_code":2}));
        }
        let result = native(
            item(
                phase,
                json!({"id":"k","type":"web_search","query":"atelier"}),
            ),
            &[kind],
        );
        assert_eq!(result[0]["data"]["query"], "atelier");
        let m = native(
            item(
                phase,
                json!({"id":"k","type":"mcp_tool_call","server":"local","tool":"count","arguments":{"type":"report"},"error":{"message":"interrupted"},"result":{"size":1}}),
            ),
            &[kind],
        );
        assert_eq!(m[0]["data"]["input"]["type"], "report");
        if phase == "item.completed" {
            assert_eq!(
                m[0]["result"],
                json!({"content":{"size":1},"is_error":true,"error":"interrupted"})
            );
        }
    }
    let m = native(
        item(
            "item.completed",
            json!({"id":"k","type":"mcp_tool_call","server":"local","tool":"count"}),
        ),
        &["tool.result"],
    );
    assert_eq!(m[0]["result"], json!({}));
    let cmd = native(
        item(
            "item.completed",
            json!({"id":"z","type":"command_execution","command":"report","status":"completed"}),
        ),
        &["tool.result"],
    );
    assert_eq!(cmd[0]["result"], json!({}));
}
#[test]
fn codex_collaboration_states_preserve_originals_and_report_parent_only_when_present() {
    let ids = ["one", "two", "three", "four", "five", "six"];
    let states = json!({"one":{"status":"pending_init"},"two":{"status":"completed"},"three":{"status":"errored"},"four":{"status":"interrupted"},"five":{"status":"new_state"}});
    let expected = [
        Some("started"),
        Some("completed"),
        Some("failed"),
        Some("stopped"),
        None,
        None,
    ];
    for tool in ["spawn_agent", "wait_agent"] {
        let v = json!({"id":"k","type":"collab_tool_call","tool":tool,"sender_thread_id":"primary","receiver_thread_ids":ids,"agents_states":states,"prompt":"please wait"});
        let begin = native(item("item.started", v.clone()), &["delegation.declared"]);
        assert_eq!(begin[0]["data"]["prompt"], "please wait");
        let r = item("item.completed", v);
        assert_eq!(r.events.len(), 7);
        for (i, key) in ids.iter().enumerate() {
            let d = &r.events[i + 1]["data"];
            assert_eq!(d["provider_agent_id"], *key);
            assert_eq!(d["state"].as_str(), expected[i]);
            assert_eq!(
                d["provider_parent_agent_id"].as_str(),
                (tool == "spawn_agent").then_some("primary")
            );
        }
        assert_eq!(r.events[5]["data"]["reported_agent_status"], "new_state");
    }
}
#[test]
fn codex_malformed_vs_deliberately_unprojected_items_are_not_equivalent() {
    for line in [
        json!({"type":"thread.started"}),
        json!({"type":"error"}),
        json!({"type":"item.completed"}),
        json!({"type":"item.completed","item":"broken"}),
    ] {
        assert_eq!(body("codex", line).disposition, Unrecognized);
    }
    for bad in [
        json!({}),
        json!({"id":"p"}),
        json!({"id":"p","type":"agent_message"}),
        json!({"id":"p","type":"command_execution"}),
        json!({"id":"p","type":"command_execution","command":"x"}),
        json!({"id":"p","type":"file_change"}),
        json!({"id":"p","type":"file_change","changes":[]}),
        json!({"id":"p","type":"mcp_tool_call"}),
        json!({"id":"p","type":"web_search"}),
        json!({"id":"p","type":"todo_list"}),
        json!({"id":"p","type":"collab_tool_call"}),
        json!({"id":"p","type":"collab_tool_call","sender_thread_id":"s","tool":"t"}),
        json!({"id":"p","type":"error"}),
        json!({"id":"p","type":"other"}),
    ] {
        assert_eq!(item("item.completed", bad).disposition, Unrecognized);
    }
    assert_eq!(
        item("item.started", json!({"id":"p","type":"file_change"})).disposition,
        Ignored
    );
    assert_eq!(
        item("item.updated", json!({"id":"p","type":"agent_message"})).disposition,
        Ignored
    );
    let turn = native(
        body(
            "codex",
            json!({"type":"turn.failed","error":{"message":"interrupted"}}),
        ),
        &["session.declared"],
    );
    assert_eq!(turn[0]["data"]["error"], "interrupted");
    let issue = native(
        item(
            "item.completed",
            json!({"id":"a","type":"error","message":"interrupted"}),
        ),
        &["session.declared"],
    );
    assert!(issue[0]["data"].get("provider_reported_loss").is_none());
}
#[test]
fn generic_events_keep_the_declared_timeline_separate_and_reject_incomplete_argv() {
    let base = json!({"type":"agentsandbox.telemetry","kind":"agent.declared","version":1,"agent_id":"named","parent_agent_id":"root","timestamp":"example","decision":"done"});
    let e = body("generic", base.clone());
    assert_eq!(e.disposition, Mapped);
    assert_eq!(
        e.events[0]["data"],
        json!({"declared_agent_id":"named","declared_parent_agent_id":"root","declared_timestamp":"example","declared_decision":"done"})
    );
    assert_eq!(e.events[0]["agent_id"], "a");
    for row in [
        json!({}),
        json!({"type":"agentsandbox.telemetry","version":2}),
        json!({"type":"agentsandbox.telemetry","version":1}),
        json!({"type":"agentsandbox.telemetry","version":1,"kind":"invalid"}),
        json!({"type":"agentsandbox.telemetry","version":1,"kind":"usage.reported","data":{"usage":{"input_tokens":-1}}}),
        json!({"type":"agentsandbox.telemetry","version":1,"kind":"session.declared","data":false}),
    ] {
        assert_eq!(body("generic", row).disposition, Unrecognized);
    }
    assert_eq!(body("unknown", base.clone()).disposition, Unrecognized);
    for (arguments, dir, ok) in [
        (vec!["x"; 64], "dir", true),
        (vec!["x"; 65], "dir", false),
        (vec![], "dir", false),
        (vec!["x"], "", false),
    ] {
        let mut copy = base.clone();
        copy["command"] = json!({"argv":arguments,"cwd":dir});
        let rec = body("generic", copy);
        assert_eq!(rec.disposition == Mapped, ok);
        if ok {
            assert_eq!(
                rec.events[0]["command"]["argv"].as_array().unwrap().len(),
                64
            );
        }
    }
    for (n, size, valid) in [
        (1, 4097, false),
        (2, 4096, true),
        (3, 2731, false),
        (3, 2730, true),
    ] {
        let mut row = base.clone();
        row["command"] = json!({"argv":vec!["a".repeat(size);n],"cwd":"dir"});
        assert_eq!(body("generic", row).disposition == Mapped, valid);
    }
    let result = body(
        "generic",
        json!({"type":"agentsandbox.telemetry","kind":"tool.result","version":1,"result":{"count":5}}),
    );
    assert_eq!(result.events[0]["result"]["count"], 5);
    let usage = body(
        "generic",
        json!({"type":"agentsandbox.telemetry","kind":"usage.reported","version":1,"data":{"usage":{"input_tokens":7,"price":"n/a"}}}),
    );
    assert_eq!(usage.events[0]["data"]["usage"], json!({"input_tokens":7}));
}
#[test]
fn projected_data_stays_within_the_wire_budget_after_json_escaping() {
    for (payload, truncated) in [
        (json!({"a":"ok"}), false),
        (json!({"a":"\n".repeat(4096),"b":"\n".repeat(4096)}), true),
        (json!({"a":vec!["🦆".repeat(1000);8]}), true),
        (json!({"a":[[[[[[[[[1]]]]]]]]]}), true),
        (json!({("k".repeat(129)):3}), true),
        (json!({"a":"é".repeat(3000)}), true),
    ] {
        let row = body(
            "generic",
            json!({"type":"agentsandbox.telemetry","kind":"file.declared","version":1,"data":payload}),
        );
        let data = &row.events[0]["data"];
        assert!(data.to_string().len() <= 12 * 1024);
        assert_eq!(data["adapter_payload_truncated"] == true, truncated);
    }
}
#[test]
fn hook_metadata_matches_the_normalized_session_and_turn() {
    for client in ["claude-code", "codex"] {
        let result = native(
            hook(
                client,
                json!({"hook_event_name":"SessionStart","session_id":"sess","model":"sample","turn_id":"turn"}),
            ),
            &["session.declared", "agent.declared"],
        );
        assert_eq!(result[0]["data"]["provider_turn_id"], "turn");
        assert_eq!(result[1]["data"]["agent_role"], "root");
        assert_eq!(
            hook(
                client,
                json!({"hook_event_name":"SessionStart","agent_id":"a","session_id":"sess"})
            )
            .events
            .len(),
            1
        );
        assert_eq!(
            hook(client, json!({"hook_event_name":"SessionStart"}))
                .events
                .len(),
            1
        );
        let stopped = native(
            hook(
                client,
                json!({"hook_event_name":"SubagentStop","agent_id":"agent","last_assistant_message":"done"}),
            ),
            &["agent.declared", "message.declared"],
        );
        assert_eq!(stopped[1]["data"]["turn_final"], true);
        assert_eq!(stopped[1]["data"]["text"], "done");
        assert_eq!(
            hook(
                client,
                json!({"hook_event_name":"SubagentStart","agent_id":"agent"})
            )
            .events
            .len(),
            1
        );
        assert_eq!(
            hook(
                client,
                json!({"hook_event_name":"SubagentStop","agent_id":"agent"})
            )
            .events
            .len(),
            1
        );
        assert_eq!(
            hook(
                client,
                json!({"hook_event_name":"Stop","last_assistant_message":"final"})
            )
            .events[0]["data"]["text"],
            "final"
        );
        assert_eq!(
            hook(client, json!({"hook_event_name":"Stop"})).events[0]["data"]["state"],
            "turn.stopped"
        );
        for v in [
            json!({}),
            json!({"hook_event_name":"SubagentStop"}),
            json!({"hook_event_name":"Other"}),
            json!({"hook_event_name":"PostToolUse"}),
        ] {
            assert_eq!(hook(client, v).disposition, Unrecognized);
        }
        assert_eq!(
            hook(client, json!({"hook_event_name":"DirectoryAdded"})).disposition,
            Ignored
        );
    }
    let post = native(
        hook(
            "claude",
            json!({"hook_event_name":"PostToolUse","duration_ms":42,"tool_use_id":"a","tool_response":{"ok":true}}),
        ),
        &["tool.result"],
    );
    assert_eq!(post[0]["result"]["content"], json!({"ok":true}));
    assert_eq!(post[0]["data"]["duration_ms"], 42);
    let failed = native(
        hook(
            "claude-code",
            json!({"hook_event_name":"PostToolUseFailure","is_interrupt":true,"error":"interrupted","tool_use_id":"a"}),
        ),
        &["tool.result"],
    );
    assert_eq!(
        failed[0]["result"],
        json!({"is_error":true,"is_interrupt":true,"error":"interrupted"})
    );
    assert_eq!(hook("unknown", json!({})).disposition, Unrecognized);
    assert_eq!(
        normalize_hook_record("codex", "{", &view(), &normalizer()).disposition,
        Invalid
    );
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
fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
}
struct SyntheticHooks {
    frames: std::collections::VecDeque<HookFrame>,
    acks: Arc<Mutex<Vec<(u64, HookAck)>>>,
    errors: Option<&'static str>,
}
impl HookTransport for SyntheticHooks {
    async fn next(&mut self) -> anyhow::Result<Option<HookFrame>> {
        if self.frames.is_empty() && self.errors == Some("read") {
            anyhow::bail!("disconnected");
        }
        Ok(self.frames.pop_front())
    }
    async fn ack(&mut self, seq: u64, ack: HookAck) -> anyhow::Result<()> {
        if self.errors == Some("write") {
            anyhow::bail!("acknowledgement lost");
        }
        self.acks.lock().unwrap().push((seq, ack));
        Ok(())
    }
}
fn message(seq: u64) -> HookFrame {
    HookFrame::Hook {
        seq,
        event: EventV1::Notification,
        payload:
            json!({"hook_event_name":"Notification","message":"sample","notification_type":"info"})
                .to_string(),
        truncated: false,
    }
}
#[test]
fn asynchronous_hook_sequence_gap_disconnect_and_valid_delivery_are_distinct() {
    for (gap, error, loss, expected) in [
        (false, None, 0, true),
        (true, None, 0, false),
        (false, Some("read"), 0, false),
        (false, Some("write"), 0, false),
        (false, None, 3, false),
    ] {
        let c = stream(ClaudeCode, ActivityLimits::default());
        let acks = Arc::new(Mutex::new(Vec::new()));
        let mut frames =
            std::collections::VecDeque::from([message(1), message(if gap { 3 } else { 2 })]);
        if loss > 0 {
            frames.push_back(HookFrame::Loss {
                seq: 3,
                count: loss,
                reason: "interrupted".to_owned(),
            });
        }
        let io = SyntheticHooks {
            frames,
            acks: acks.clone(),
            errors: error,
        };
        let outcome = runtime().block_on(pump_hooks(c.clone(), io));
        c.confirm_hook_drain(&outcome).unwrap();
        assert_eq!(outcome.sequence_gaps, u64::from(gap));
        assert_eq!(outcome.transport_error, error.is_some());
        assert_eq!(outcome.declared_losses, loss);
        if error == Some("write") {
            assert!(acks.lock().unwrap().is_empty());
            assert_eq!(outcome.hooks, 1);
        } else {
            assert_eq!(
                acks.lock().unwrap().as_slice(),
                [
                    (1, HookAck::Recorded),
                    (if gap { 3 } else { 2 }, HookAck::Recorded)
                ]
            );
        }
        readable(&c);
        ack(&c);
        let r = c.finish().unwrap();
        assert_eq!(r.complete, expected);
        assert_eq!(r.hook.declared_losses, loss);
        assert_eq!(
            r.hook_channel,
            if error.is_some() { "failed" } else { "closed" }
        );
        assert_eq!(queue(&c)[0].event.data["complete"], expected);
    }
}
#[test]
fn temporary_backlog_keeps_the_same_stdout_record_before_continuing() {
    let c = stream(
        Codex,
        ActivityLimits {
            max_backlog_events: 1,
            ..Default::default()
        },
    );
    let (tap, rx) = stdout_tap();
    let worker = c.clone();
    let result = runtime().block_on(async {
        tap.send(b"{\"type\":\"turn.started\"}\n{\"type\":\"turn.completed\"}\n")
            .await;
        drop(tap);
        let task = tokio::spawn(pump(worker, rx));
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c.summary().unwrap().stalled || queue(&c).len() < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let wait = queue(&c);
        assert_eq!(wait[0].event.data["state"], "turn.started");
        assert_eq!(wait[1].event.data["state"], "stalled");
        ack(&c);
        tokio::time::timeout(Duration::from_secs(4), task)
            .await
            .unwrap()
            .unwrap()
    });
    assert!(result.stalled);
    assert_eq!(result.lines, 2);
    assert_eq!(result.overflow_bytes, 0);
    assert_eq!(names(&c), ["session.declared"]);
    assert_eq!(queue(&c)[0].event.data["state"], "turn.completed");
    let counts = c.summary().unwrap().stdout.unwrap();
    assert_eq!(
        (counts.records, counts.mapped, counts.events, counts.dropped),
        (2, 2, 2, 0)
    );
    ack(&c);
}
#[test]
fn incomplete_but_nonblocked_output_is_an_observed_loss() {
    for (size, kind) in [
        (7, "unterminated_final_record"),
        (MAX_LINE_BYTES + 1, "oversized_record"),
    ] {
        let c = stream(Codex, ActivityLimits::default());
        attach_and_drain(&c);
        let (tap, rx) = stdout_tap();
        let v = runtime().block_on(async {
            tap.send(&vec![b'a'; size]).await;
            if size > MAX_LINE_BYTES {
                tap.send(b"\n").await;
            }
            drop(tap);
            pump(c.clone(), rx).await
        });
        assert_eq!(v.unterminated_final_record, size == 7);
        assert_eq!(v.oversized, u64::from(size > MAX_LINE_BYTES));
        assert_eq!(v.lines, 0);
        assert_eq!(queue(&c)[0].event.data["reason"], kind);
        ack(&c);
        assert!(!c.finish().unwrap().complete);
    }
}
#[test]
fn loss_reasons_and_transient_errors_are_preserved_after_the_last_acknowledgement() {
    for failure in ["closed", "closure_unknown", "failed", "stalled"] {
        let c = stream(Codex, ActivityLimits::default());
        attach_and_drain(&c);
        c.channel_state(Stdout, failure, Some("interruption"));
        ack(&c);
        assert_eq!(c.finish().unwrap().complete, failure == "stalled");
    }
    let c = stream(Codex, ActivityLimits::default());
    attach_and_drain(&c);
    assert_eq!(c.stdout_overflow(99), Recorded);
    assert_eq!(queue(&c)[0].event.data["bytes"], 99);
    assert_eq!(
        queue(&c)[0].event.data["reason"],
        "stdout_stall_limit_exceeded"
    );
    ack(&c);
    assert!(!c.finish().unwrap().complete);
    let c = stream(ClaudeCode, ActivityLimits::default());
    attach_and_drain(&c);
    assert_eq!(c.declared_hook_loss(u64::MAX, "late"), Recorded);
    assert_eq!(c.declared_hook_loss(1, "late"), Recorded);
    ack(&c);
    let r = c.finish().unwrap();
    assert!(!r.complete);
    assert_eq!(r.hook.declared_losses, u64::MAX);
}
#[test]
fn invalid_hooks_unknown_json_and_truncated_messages_keep_distinct_counters() {
    let c = stream(ClaudeCode, ActivityLimits::default());
    attach_and_drain(&c);
    for (payload, disp) in [
        ("{", Invalid),
        ("{}", Unrecognized),
        (r#"{"hook_event_name":"DirectoryAdded"}"#, Ignored),
    ] {
        assert_eq!(c.hook_record(payload, false), (Recorded, disp));
    }
    assert_eq!(
        c.hook_record(&"x".repeat(MAX_LINE_BYTES + 1), false),
        (Recorded, Oversized)
    );
    assert_eq!(
        c.hook_record(
            r#"{"hook_event_name":"Stop","last_assistant_message":"output"}"#,
            true
        ),
        (Recorded, Mapped)
    );
    let output = queue(&c);
    assert_eq!(output.len(), 1);
    assert_eq!(output[0].event.data["hook_input_truncated"], true);
    ack(&c);
    let result = c.finish().unwrap();
    let m = result.hook;
    assert_eq!(
        (
            m.records,
            m.invalid,
            m.ignored,
            m.unrecognized,
            m.oversized,
            m.mapped,
            m.events
        ),
        (5, 1, 1, 1, 1, 1, 1)
    );
    assert!(!result.complete);
}
#[test]
fn repeated_forward_attempts_keep_batch_identity_and_resume_the_exact_next_item() {
    let c = stream(Codex, ActivityLimits::default());
    for _ in 0..65 {
        assert_eq!(json_line(&c, json!({"type":"turn.started"})), Recorded);
    }
    let snapshots = Arc::new(Mutex::new(Vec::new()));
    let dest = DeliveryFixture {
        snapshots: snapshots.clone(),
        step: "retry",
    };
    let (_tx, stop) = tokio::sync::watch::channel(true);
    let r = runtime().block_on(forward(c.clone(), &dest, stop, Duration::from_secs(3)));
    assert_eq!(
        (
            r.failed_attempts,
            r.delivered_through,
            r.undelivered,
            r.blocked
        ),
        (1, 65, Some(0), None)
    );
    assert!(queue(&c).is_empty());
    let observed = snapshots.lock().unwrap();
    assert_eq!(observed.len(), 3);
    assert_eq!(observed[0], observed[1]);
    assert_eq!(observed[0].len(), 64);
    assert_eq!(observed[2], vec![(65, event_id(sid(), 65))]);
}
struct DeliveryFixture {
    snapshots: Arc<Mutex<Vec<Vec<(u64, String)>>>>,
    step: &'static str,
}
impl ActivitySink for DeliveryFixture {
    async fn deliver(&self, batch: &[SpooledEvent]) -> anyhow::Result<()> {
        let current = {
            let mut h = self.snapshots.lock().unwrap();
            h.push(batch.iter().map(|x| (x.seq, x.event.id.clone())).collect());
            h.len()
        };
        match self.step {
            "retry" if current == 1 => Err(DeliveryRefusal::unavailable().into()),
            "always" => Err(DeliveryRefusal::new(
                Some(503),
                DeliveryClass::Wait,
                DeliveryReason::WaitForOperator,
            )
            .into()),
            "conflict" => {
                Err(
                    DeliveryRefusal::new(Some(409), DeliveryClass::Blocked, DeliveryReason::Stop)
                        .with_code("operation_conflict")
                        .into(),
                )
            }
            "lost" => std::future::pending().await,
            "stalled" => anyhow::bail!("interruption"),
            _ => Ok(()),
        }
    }
}
#[test]
fn temporary_loss_and_final_conflict_retain_the_batch_without_advancing_delivery() {
    for step in ["always", "conflict", "lost", "stalled"] {
        let c = stream(Codex, ActivityLimits::default());
        json_line(&c, json!({"type":"turn.started"}));
        let dest = DeliveryFixture {
            snapshots: Default::default(),
            step,
        };
        let (_tx, stop) = tokio::sync::watch::channel(true);
        let result =
            runtime().block_on(forward(c.clone(), &dest, stop, Duration::from_millis(150)));
        assert_eq!(result.delivered_through, 0);
        assert_eq!(result.failed_attempts, 1);
        assert_eq!(result.undelivered, Some(1));
        assert_eq!(result.blocked, (step == "conflict").then_some("stop"));
        assert_eq!(queue(&c)[0].seq, 1);
        assert_eq!(dest.snapshots.lock().unwrap().len(), 1);
        assert!(result.last_error.is_some());
        let dest = DeliveryFixture {
            snapshots: Default::default(),
            step: "recovered",
        };
        let (tx, stop) = tokio::sync::watch::channel(false);
        drop(tx);
        let ok = runtime().block_on(forward(c.clone(), &dest, stop, Duration::from_secs(2)));
        assert_eq!(ok.undelivered, Some(0));
        assert_eq!(ok.delivered_through, 1);
        assert_eq!(
            dest.snapshots.lock().unwrap()[0],
            vec![(1, event_id(sid(), 1))]
        );
    }
}
#[test]
fn a_zero_drain_budget_never_calls_the_sink_and_an_empty_ended_channel_is_idle() {
    let c = stream(Codex, ActivityLimits::default());
    let sink = DeliveryFixture {
        snapshots: Default::default(),
        step: "recovered",
    };
    let (tx, stop) = tokio::sync::watch::channel(false);
    let c2 = c.clone();
    let result = runtime().block_on(async {
        let j = tokio::spawn(async move {
            let dst = DeliveryFixture {
                snapshots: Default::default(),
                step: "recovered",
            };
            forward(c2, &dst, stop, Duration::from_secs(1)).await
        });
        tokio::task::yield_now().await;
        tx.send_replace(true);
        j.await.unwrap()
    });
    assert_eq!(result.undelivered, Some(0));
    assert_eq!(result.failed_attempts, 0);
    json_line(&c, json!({"type":"turn.started"}));
    let (_tx, stop) = tokio::sync::watch::channel(true);
    let r = runtime().block_on(forward(c.clone(), &sink, stop, Duration::ZERO));
    assert_eq!(r.undelivered, Some(1));
    assert_eq!(r.failed_attempts, 0);
    assert!(sink.snapshots.lock().unwrap().is_empty());
}
#[test]
fn finalization_is_idempotent_and_late_samples_cannot_change_its_persisted_bytes() {
    let c = stream(Codex, ActivityLimits::default());
    attach_and_drain(&c);
    let r = c.finish().unwrap();
    assert!(r.complete);
    let first = serde_json::to_value(queue(&c)[0].event.clone()).unwrap();
    assert_eq!(c.stdout_line(br#"{"type":"turn.started"}"#), Dropped);
    assert_eq!(c.channel_state(Stdout, "sequence_gap", None), Dropped);
    assert_eq!(c.channel_state(Hook, "closed", None), Dropped);
    assert_eq!(c.declared_hook_loss(1, "late"), Dropped);
    assert_eq!(c.stdout_unframed("oversized_record"), Dropped);
    assert_eq!(c.stdout_overflow(1), Dropped);
    c.ensure_replay_coverage().unwrap();
    let next = c.finish().unwrap();
    assert_eq!(
        serde_json::to_value(r).unwrap(),
        serde_json::to_value(next).unwrap()
    );
    assert_eq!(queue(&c).len(), 1);
    assert_eq!(
        first,
        serde_json::to_value(queue(&c)[0].event.clone()).unwrap()
    );
}
#[test]
fn summary_distinguishes_queued_drained_faulted_and_oversized_records() {
    let c = stream(Codex, ActivityLimits::default());
    c.confirm_hook_drain(&HookPumpOutcome::default()).unwrap();
    assert!(!c.summary().unwrap().complete);
    attach_and_drain(&c);
    let text = json!({"type":"turn.started"});
    json_line(&c, text.clone());
    assert!(!c.summary().unwrap().complete);
    ack(&c);
    assert!(c.summary().unwrap().complete);
    let c = stream(
        Codex,
        ActivityLimits {
            max_backlog_events: 1,
            ..Default::default()
        },
    );
    attach_and_drain(&c);
    json_line(&c, text);
    let r = c.summary().unwrap();
    assert!(r.audit_unavailable);
    assert!(!r.complete);
    assert_eq!(c.hook(r#"{"hook_event_name":"Stop"}"#, false), Unavailable);
    ack(&c);
    assert_eq!(c.summary().unwrap().hook.refused, 1);
    assert!(!c.summary().unwrap().complete);
    for (line, want) in [
        (b"[]".to_vec(), Invalid),
        (vec![b'a'; MAX_LINE_BYTES + 1], Oversized),
        (b"{".to_vec(), Invalid),
    ] {
        let c = stream(ClaudeCode, ActivityLimits::default());
        attach_and_drain(&c);
        c.stdout_line(&line);
        let response = c.finish().unwrap();
        assert!(!response.complete);
        let count = response.stdout.unwrap();
        assert_eq!(count.records, 1);
        assert_eq!(count.invalid, u64::from(want == Invalid));
        assert_eq!(count.oversized, u64::from(want == Oversized));
    }
    let c = stream(ClaudeCode, ActivityLimits::default());
    attach_and_drain(&c);
    c.hook("[]", false);
    assert!(!c.summary().unwrap().complete);
    assert_eq!(c.summary().unwrap().hook.invalid, 1);
}
#[test]
fn restored_history_counts_provider_loss_separately_and_respects_smaller_budgets() {
    let disk = NamedTempFile::new().unwrap();
    let mut file = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    let mut events = vec![];
    for (source, provenance, kind, reason) in [
        ("runner", "declared", "activity.loss", "loss"),
        ("source", "observed", "activity.loss", "loss"),
        ("runner", "observed", "activity.loss", "other"),
        ("codex-adapter", "observed", "activity.item", "lag"),
        ("codex-adapter", "declared", "activity.item", "lag"),
    ] {
        let mut v = Event::new(kind);
        v.source = source.into();
        v.provenance = provenance.into();
        v.data = json!({"reason":reason,"provider_reported_loss":true});
        events.push(v);
    }
    file.append(events).unwrap();
    drop(file);
    for (limit, exhausted) in [(4, true), (5, false)] {
        let (p, _) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
        let c = from_spool(
            p,
            Codex,
            ActivityLimits {
                max_events: limit,
                max_backlog_events: limit,
                ..Default::default()
            },
        );
        let r = c.summary().unwrap();
        assert_eq!(r.budget_exhausted, exhausted);
        assert_eq!(r.stdout.unwrap().declared_losses, 1);
    }
}
#[test]
fn forwarder_never_accepts_an_acknowledgement_that_cannot_be_recorded() {
    let disk = NamedTempFile::new().unwrap();
    let mut p = ActivitySpool::fixture(disk.reopen().unwrap(), sid()).unwrap();
    p.append(vec![Event::new("activity.sample")]).unwrap();
    drop(p);
    let (read_only, _) =
        ActivitySpool::load_fixture(File::open(disk.path()).unwrap(), sid()).unwrap();
    let c = from_spool(read_only, Codex, ActivityLimits::default());
    let sink = DeliveryFixture {
        snapshots: Default::default(),
        step: "ok",
    };
    let (_tx, stop) = tokio::sync::watch::channel(true);
    let r = runtime().block_on(forward(c.clone(), &sink, stop, Duration::from_secs(2)));
    assert_eq!(
        (r.failed_attempts, r.delivered_through, r.undelivered),
        (1, 0, None)
    );
    assert!(r.last_error.is_some());
    assert!(c.audit_unavailable());
    assert_eq!(queue(&c)[0].seq, 1);
    assert_eq!(json_line(&c, json!({"type":"turn.started"})), Unavailable);
    let (fresh, info) = ActivitySpool::load_fixture(disk.reopen().unwrap(), sid()).unwrap();
    assert_eq!(info.delivered_through, 0);
    assert_eq!(fresh.pending(1, 1)[0].seq, 1);
}
#[test]
fn a_closed_or_stalled_tap_preserves_the_total_undelivered_byte_count() {
    let c = stream(Codex, ActivityLimits::default());
    let (tap, rx) = stdout_tap_with_stall(Duration::from_millis(1));
    let result = runtime().block_on(async {
        for _ in 0..TAP_CHUNKS {
            tap.send(b"").await;
        }
        tap.send(&[1, 2, 3]).await;
        tap.send(&[4, 5]).await;
        drop(tap);
        pump(c.clone(), rx).await
    });
    assert_eq!(result.overflow_bytes, 5);
    assert_eq!(result.lines, 0);
    let rows = queue(&c);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].event.data["bytes"], 5);
    assert_eq!(rows[0].event.data["reason"], "stdout_stall_limit_exceeded");
    let closed = stream(Codex, ActivityLimits::default());
    let (tap, rx) = stdout_tap();
    let stopped = tap.stall_release();
    let r = runtime().block_on(async {
        for _ in 0..TAP_CHUNKS {
            tap.send(b"").await;
        }
        stopped.send_replace(true);
        tap.send(b"abc").await;
        drop(tap);
        pump(closed.clone(), rx).await
    });
    assert_eq!(r.overflow_bytes, 3);
    assert_eq!(
        queue(&closed)[0].event.data["reason"],
        "stdout_not_forwarded"
    );
}
#[test]
fn source_set_and_generic_fields_do_not_silently_change_on_missing_values() {
    let mut data = json!({"type":"agentsandbox.telemetry","kind":"agent.declared","version":1,"agent_id":"id","data":{"counter":7}});
    let r = body("generic", data.clone());
    assert_eq!(r.events[0]["data"]["declared_agent_id"], "id");
    assert!(
        r.events[0]["data"]
            .get("declared_parent_agent_id")
            .is_none()
    );
    data["kind"] = json!("tool.result");
    assert_eq!(
        body("generic", data.clone()).events[0]["result"],
        Value::Null
    );
    data["command"] = json!({"argv":["x"],"cwd":"a".repeat(4097)});
    assert_eq!(body("generic", data).disposition, Unrecognized);
    let giant = json!({"type":"agentsandbox.telemetry","kind":"tool.result","version":1,"data":{"list":vec!["x".repeat(4096);8],"tail":"skipped"}});
    let r = body("generic", giant);
    let d = &r.events[0]["data"];
    assert_eq!(d["adapter_payload_truncated"], true);
    assert!(d.get("tail").is_none());
    let r = native(
        item(
            "item.completed",
            json!({"id":"a","type":"collab_tool_call","sender_thread_id":"one","receiver_thread_ids":["","only","x".repeat(257)],"tool":"wait_agent"}),
        ),
        &["delegation.declared", "agent.declared"],
    );
    assert_eq!(r[0]["data"]["provider_receiver_agent_ids"], json!(["only"]));
    assert!(r[0]["data"].get("prompt").is_none());
    let response = native(
        body(
            "claude",
            json!({"type":"assistant","is_api_error_message":true,"message":{"content":[{"type":"tool_use","id":"a","name":"Agent","input":{}}]}}),
        ),
        &["tool.requested", "delegation.declared"],
    );
    assert!(response[1]["data"].get("description").is_none());
    assert!(response[1]["data"].get("api_error").is_none());
}
'''

if __name__ == '__main__':
    sys.exit(main())
