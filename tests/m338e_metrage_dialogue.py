"""Offline branch tests against the checked-out AI-Guard Rust code: dialogue.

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


SUPPORT = []
DEPS_NEEDED = ['anyhow', 'serde', 'serde_json', 'sha2', 'hex', 'uuid', 'tokio']
SPANS = {'src/control.rs': [(417, 453), (462, 471)],
 'src/json.rs': [(1, 82)],
 'src/control/session_message.rs': [(24, 52), (55, 341), (565, 574), (581, 634)],
 'src/control/session_message/claude.rs': [(1, 241)],
 'src/control/session_control.rs': [(391, 391), (411, 419), (651, 654)],
 'src/runtime/conversation.rs': [(25, 58), (170, 191)]}
ADAPTERS = {'src/control.rs': {416: 'use serde::Serialize;use sha2::{Sha256,Digest};pub mod session_control;pub mod '
                         'session_message;'},
 'src/control/session_message.rs': {564: 'impl Inbox {',
                                    635: '}',
                                    636: 'pub struct Inbox(pub std::collections::VecDeque<String>); impl '
                                         'Inbox{fn read_line(&mut '
                                         'self,_:Duration)->io::Result<String>{self.0.pop_front().ok_or_else(||io::ErrorKind::UnexpectedEof.into())}pub '
                                         'fn next(&mut '
                                         'self,id:u64,t:Instant)->io::Result<Value>{self.read_codex_response(id,t)}}'},
 'src/control/session_control.rs': {390: 'use super::{invalid,uuid,ControlFailure};use ::uuid::Uuid;'},
 'src/runtime/conversation.rs': {24: 'use crate::control::session_message::MAX_FRAME_BYTES;use '
                                     'anyhow::{Context,Result,ensure};use '
                                     'tokio::{io::{AsyncBufRead,AsyncBufReadExt,AsyncRead,AsyncWrite,BufReader},time::{Instant,timeout_at}};',
                                 59: 'pub fn count(&self)->u64{self.read_bytes}}'}}
MODULES = {'src/root.rs': 'pub mod control;'}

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
    with tempfile.TemporaryDirectory(prefix="m338e-metrage-dialogue-") as dirname:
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
#![allow(dead_code, unused_imports)]
#[path = "src/root.rs"]
mod underlying;
pub use underlying::control;
#[path = "src/runtime/conversation.rs"]
mod channel;
#[path = "src/json.rs"]
mod json;
use control::session_message::{self as wire, claude::*, *};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;
fn key(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
fn stream() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
}
fn response(n: u64, id: &str, state: &str) -> Value {
    json!({"id":n,"jsonrpc":"2.0","result":{"turn":{"id":id,"items":[],"status":state}}})
}
fn end(id: &str, state: &str) -> Value {
    json!({"method":"turn/completed","jsonrpc":"2.0","params":{"threadId":"dialogue","turn":{"id":id,"items":[],"status":state}}})
}
fn frame(v: &Value) -> String {
    format!("{v}\n")
}
fn text() -> &'static str {
    "Premier paragraphe.\nLigne 2\t📚 Été, 3.14"
}
#[test]
fn text_wire_preserves_message_and_rejects_an_extra_frame_or_unfinished_line() {
    let req = TurnRequestV1 {
        rpc_id: 7,
        thread_id: "dialogue".into(),
        text: text().into(),
    };
    let encoded = req.frame().unwrap();
    assert!(!encoded.contains('\n'));
    assert!(decode_line(&encoded).is_err());
    for suffix in ["\n", "\r\n"] {
        let decoded = decode_line(&format!("{encoded}{suffix}")).unwrap();
        assert_eq!(
            decoded,
            json!({"id":7,"method":"turn/start","params":{"threadId":"dialogue","input":[{"type":"text","text":text()}]}})
        );
    }
    for bad in [
        "",
        "\n",
        "{}\n{}\n",
        "[]\n",
        "true\n",
        "{\n",
        "{\"status\":\"one\",\"status\":\"two\"}\n",
    ] {
        assert!(decode_line(bad).is_err());
    }
}
#[test]
fn byte_boundaries_are_consistent_for_multibyte_input_and_newlines() {
    for (input, ok) in [
        ("a".repeat(8192), true),
        ("é".repeat(4096), true),
        ("é".repeat(4097), false),
        ("a".repeat(8193), false),
        (String::new(), false),
        ("a\rb".into(), false),
        ("\n\t".repeat(4096), true),
    ] {
        let mut codec = ConversationAdapterV1::new();
        let started = codec.issue_turn(key(1), "dialogue", &input);
        assert_eq!(started.is_ok(), ok);
        if let Ok(req) = started {
            assert_eq!(
                decode_line(&format!("{}\n", req.frame().unwrap())).unwrap()["params"]["input"][0]
                    ["text"],
                input
            );
        } else {
            assert!(codec.pending().is_none());
        }
        let mut other = ClaudeStreamJsonAdapterV1::new(key(5)).unwrap();
        let line = other.issue_turn(key(8), &input);
        assert_eq!(line.is_ok(), ok);
        if let Ok(line) = line {
            assert_eq!(
                decode_line(&format!("{line}\n")).unwrap()["message"]["content"],
                input
            );
        }
    }
}
#[test]
fn codex_turn_state_keeps_one_request_until_outcome_or_explicit_close() {
    for outcome in ["completed", "interrupted", "failed"] {
        let mut c = ConversationAdapterV1::new();
        assert!(c.pending().is_none());
        assert_eq!(
            c.reconcile_response(&response(1, "turn", "completed")),
            None
        );
        let req = c.issue_turn(key(8), "dialogue", text()).unwrap();
        assert_eq!(req.rpc_id, 1);
        assert!(c.issue_turn(key(9), "dialogue", "second").is_err());
        assert_eq!(c.reconcile_outcome(&end("turn", outcome)), None);
        assert!(!c.pending().unwrap().completed);
        assert_eq!(
            c.reconcile_response(&response(1, "turn", "inProgress")),
            Some(AckObservationV1::Acknowledged {
                turn_id: "turn".into()
            })
        );
        assert_eq!(
            c.reconcile_response(&response(1, "turn", "inProgress")),
            None
        );
        assert_eq!(
            c.reconcile_outcome(&end("turn", "inProgress")),
            Some(OutcomeObservationV1::DivergentProvenance)
        );
        assert_eq!(
            c.reconcile_outcome(&end("turn", outcome)),
            Some(OutcomeObservationV1::Completed {
                turn_id: "turn".into(),
                status: outcome.into()
            })
        );
        assert_eq!(c.reconcile_outcome(&end("turn", outcome)), None);
        let completed = c.close_turn().unwrap();
        assert!(completed.completed);
        assert_eq!(completed.operation_id, key(8));
        assert_eq!(completed.acknowledged_turn_id.as_deref(), Some("turn"));
        let next = c.issue_turn(key(9), "dialogue", "second").unwrap();
        assert_eq!(next.rpc_id, 2);
        assert!(!c.close_turn().unwrap().completed);
    }
}
#[test]
fn rpc_error_and_shape_classification_cannot_be_confused_with_success() {
    use AckObservationV1::*;
    let invalid = vec![
        (json!({"id":7,"jsonrpc":"1.0"}), NotAResponse),
        (json!({"jsonrpc":"2.0"}), NotAResponse),
        (json!({"id":8}), DiscordantId),
        (json!({"id":7,"method":"notice"}), Malformed),
        (json!({"id":7,"params":{}}), Malformed),
        (
            json!({"id":7,"error":{"code":-321,"message":"stop"}}),
            Rejected,
        ),
        (
            json!({"id":7,"error":{"code":"x","message":"end"}}),
            Malformed,
        ),
        (json!({"id":7,"error":{"code":-1}}), Malformed),
        (
            json!({"id":7,"error":{"code":4,"message":"bad"},"result":{}}),
            Malformed,
        ),
        (json!({"id":7,"result":{}}), Malformed),
        (
            json!({"id":7,"result":{"turn":{"id":"a","items":{},"status":"completed"}}}),
            Malformed,
        ),
        (response(7, "", "completed"), Malformed),
        (response(7, "turn", "skipped"), Malformed),
    ];
    for (item, expected) in invalid {
        assert_eq!(observe_response(&item, 7), expected);
    }
    let mut rejected = ConversationAdapterV1::new();
    rejected.issue_turn(key(3), "dialogue", "sample").unwrap();
    assert_eq!(
        rejected.reconcile_response(&json!({"id":1,"error":{"code":-1,"message":"stopped"}})),
        Some(Rejected)
    );
    assert!(
        rejected
            .close_turn()
            .unwrap()
            .acknowledged_turn_id
            .is_none()
    );
}
#[test]
fn outcome_notifications_must_carry_the_expected_shape_and_terminal_state() {
    use OutcomeObservationV1::*;
    for (field, val) in [
        ("id", json!(1)),
        ("result", json!({})),
        ("error", json!({})),
        ("method", json!("turn/started")),
        ("jsonrpc", json!("invalid")),
    ] {
        let mut v = end("a", "completed");
        v[field] = val;
        assert_eq!(observe_outcome(&v, "a"), NotAnOutcome);
    }
    for item in [
        end("b", "completed"),
        end("a", "inProgress"),
        end("a", "pending"),
        json!({"method":"turn/completed","params":{"threadId":""}}),
    ] {
        assert_eq!(observe_outcome(&item, "a"), DivergentProvenance);
    }
    let mut c = ConversationAdapterV1::new();
    c.issue_turn(key(8), "dialogue", "hello").unwrap();
    c.reconcile_response(&response(1, "turn", "inProgress"))
        .unwrap();
    let mut later = end("turn", "completed");
    later["params"]["threadId"] = json!("another-turn");
    assert_eq!(c.reconcile_outcome(&later), Some(DivergentProvenance));
    assert!(!c.pending().unwrap().completed);
}
#[test]
fn interrupted_handshake_consumes_the_notification_budget_exactly_once() {
    use std::io::ErrorKind;
    for n in [0, 1, 31, 32, 33] {
        let mut q = Inbox(
            (0..n)
                .map(|_| frame(&json!({"method":"progress","params":{"step":2}})))
                .collect(),
        );
        q.0.push_back(frame(&response(2, "turn", "inProgress")));
        let answer = q.next(2, Instant::now() + Duration::from_secs(3));
        if n <= 32 {
            assert_eq!(answer.unwrap()["turn"]["id"], "turn");
            assert!(q.0.is_empty());
        } else {
            assert_eq!(answer.unwrap_err().kind(), ErrorKind::InvalidData);
            assert_eq!(q.0.len(), 1);
        }
    }
    let mut q = Inbox([frame(&response(2, "a", "completed"))].into());
    assert_eq!(
        q.next(2, Instant::now()).unwrap_err().kind(),
        ErrorKind::TimedOut
    );
    assert_eq!(q.0.len(), 1);
    for bad in [
        json!({"jsonrpc":"1.0","id":9}),
        json!({}),
        json!({"method":"progress","error":{}}),
        json!({"method":"progress","result":{}}),
        json!({"id":99}),
        json!({"id":2,"method":"push"}),
        json!({"id":2,"error":{}}),
        json!({"id":2}),
    ] {
        let mut q = Inbox([frame(&bad)].into());
        assert_eq!(
            q.next(2, Instant::now() + Duration::from_secs(1))
                .unwrap_err()
                .kind(),
            ErrorKind::InvalidData
        );
    }
}
#[test]
fn claude_replay_then_terminal_outcome_reopens_the_next_turn_only_once() {
    use ClaudeObservationV1::*;
    use ClaudeTurnOutcomeV1::*;
    for (subtype, error, expected) in [
        ("success", false, Success),
        ("error_during_execution", true, ExecutionError),
        ("error_max_turns", true, MaxTurns),
        ("error_max_budget_usd", true, MaxBudgetUsd),
        (
            "error_max_structured_output_retries",
            true,
            MaxStructuredOutputRetries,
        ),
    ] {
        let mut c = ClaudeStreamJsonAdapterV1::new(key(1)).unwrap();
        let init = json!({"type":"system","subtype":"init","session_id":key(1),"uuid":key(11)});
        assert_eq!(
            c.reconcile_line(&frame(&init)).unwrap(),
            Some(InitializationReported {
                session_id: key(1),
                frame_uuid: key(11)
            })
        );
        assert_eq!(c.reconcile_line(&frame(&init)).unwrap(), None);
        let mut replay: Value =
            serde_json::from_str(&c.issue_turn(key(8), text()).unwrap()).unwrap();
        let result = json!({"type":"result","session_id":key(1),"uuid":key(9),"user_message_uuid":key(8),"subtype":subtype,"is_error":error,"user_message_uuids":[key(8)]});
        assert_eq!(c.reconcile_line(&frame(&result)).unwrap(), None);
        assert!(c.issue_turn(key(9), "next").is_err());
        replay["isReplay"] = json!(true);
        if error {
            replay["message"]["content"] = json!([{"type":"text","text":text()}]);
        }
        assert_eq!(
            c.reconcile_line(&frame(&replay)).unwrap(),
            Some(ExactReplay {
                message_uuid: key(8)
            })
        );
        assert_eq!(c.reconcile_line(&frame(&replay)).unwrap(), None);
        assert_eq!(
            c.reconcile_line(&frame(&result)).unwrap(),
            Some(Result {
                message_uuid: key(8),
                result_uuid: key(9),
                outcome: expected
            })
        );
        assert_eq!(c.reconcile_line(&frame(&result)).unwrap(), None);
        assert!(c.issue_turn(key(12), "next").is_ok());
    }
}
#[test]
fn claude_malformed_content_does_not_count_as_replay_or_result() {
    let mut client = ClaudeStreamJsonAdapterV1::new(key(1)).unwrap();
    let mut replay: Value = serde_json::from_str(&client.issue_turn(key(2), "a").unwrap()).unwrap();
    replay["isReplay"] = json!(true);
    for (path, bad) in [
        ("/isReplay", json!(false)),
        ("/message/role", json!("assistant")),
        ("/message/content", json!("different")),
        ("/message/content", json!([])),
        ("/message/content", json!([{"type":"text","text":"d"}])),
        ("/message/content", json!([{"type":"image","text":"a"}])),
        ("/message/content", json!({})),
    ] {
        let mut v = replay.clone();
        *v.pointer_mut(path).unwrap() = bad;
        assert_eq!(client.reconcile_line(&frame(&v)).unwrap(), None);
    }
    let ready = client.reconcile_line(&frame(&replay)).unwrap();
    assert_eq!(
        ready,
        Some(ClaudeObservationV1::ExactReplay {
            message_uuid: key(2)
        })
    );
    for (subtype, flag) in [
        ("success", true),
        ("error_during_execution", false),
        ("unmapped", false),
    ] {
        let result = json!({"type":"result","uuid":key(3),"session_id":key(1),"user_message_uuid":key(2),"subtype":subtype,"is_error":flag});
        assert_eq!(client.reconcile_line(&frame(&result)).unwrap(), None);
    }
    assert!(client.issue_turn(key(7), "next").is_err());
}
#[test]
fn a_complete_reply_reads_lf_or_crlf_at_any_chunk_boundary() {
    stream().block_on(async {
        let v = response(2, "dialogue-Été", "completed");
        for suffix in ["\n", "\r\n"] {
            let bytes = format!("{v}{suffix}").into_bytes();
            for i in 0..=bytes.len() {
                let (rx, mut tx) = tokio::io::duplex(16);
                let head = bytes[..i].to_owned();
                let rest = bytes[i..].to_owned();
                let producer = tokio::spawn(async move {
                    tx.write_all(&head).await.unwrap();
                    tokio::task::yield_now().await;
                    tx.write_all(&rest).await.unwrap();
                });
                let mut pipe = channel::ConversationPipes::new(tokio::io::sink(), rx);
                let line = pipe
                    .read(tokio::time::Instant::now() + Duration::from_secs(2))
                    .await
                    .unwrap();
                producer.await.unwrap();
                assert_eq!(pipe.count(), bytes.len() as u64);
                assert_eq!(decode_line(&line).unwrap(), v);
                pipe.idle_output().await.unwrap();
            }
        }
    });
}
#[test]
fn line_budget_counts_the_delimiter_and_tracks_every_consumed_byte() {
    stream().block_on(async {
        for n in [MAX_FRAME_BYTES - 1, MAX_FRAME_BYTES, MAX_FRAME_BYTES + 1] {
            let mut wire = vec![b'a'; n - 1];
            wire.push(b'\n');
            let mut p =
                channel::ConversationPipes::new(tokio::io::sink(), std::io::Cursor::new(wire));
            let v = p
                .read(tokio::time::Instant::now() + Duration::from_secs(1))
                .await;
            assert_eq!(v.is_ok(), n <= MAX_FRAME_BYTES);
            if n <= MAX_FRAME_BYTES {
                assert_eq!(p.count(), n as u64);
            }
        }
        for data in [b"last fragment".to_vec(), vec![0xff, b'\n'], Vec::new()] {
            let mut p = channel::ConversationPipes::new(
                tokio::io::sink(),
                std::io::Cursor::new(data.clone()),
            );
            assert!(
                p.read(tokio::time::Instant::now() + Duration::from_secs(1))
                    .await
                    .is_err()
            );
            assert_eq!(p.count(), data.len() as u64);
        }
        let mut p = channel::ConversationPipes::new(
            tokio::io::sink(),
            std::io::Cursor::new(b"unfinished".to_vec()),
        );
        assert!(p.idle_output().await.is_err());
    });
}
'''

if __name__ == '__main__':
    sys.exit(main())
