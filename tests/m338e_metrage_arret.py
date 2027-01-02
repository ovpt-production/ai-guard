"""Offline branch tests against the checked-out AI-Guard Rust code: arret.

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
DEPS_NEEDED = ['anyhow', 'clap', 'chrono', 'serde', 'serde_json', 'tokio', 'uuid', 'hex']
SPANS = {'src/runtime.rs': [(288, 293), (866, 871), (938, 1034)],
 'src/runtime/observation.rs': [(1, 173)],
 'src/runtime/terminal.rs': [(730, 761)],
 'src/runtime/deadline_supervision.rs': [(4, 136),
                                         (177, 205),
                                         (247, 248),
                                         (253, 308),
                                         (323, 380),
                                         (399, 513),
                                         (516, 639),
                                         (701, 717)],
 'src/runtime/batch_io.rs': [(23, 38),
                             (98, 102),
                             (323, 348),
                             (423, 438),
                             (456, 488),
                             (579, 616),
                             (638, 649)],
 'src/runtime/control_outcome.rs': [(10, 64),
                                    (164, 172),
                                    (189, 210),
                                    (216, 246),
                                    (358, 394),
                                    (409, 456)],
 'src/provider_activity/session.rs': [(31, 82)]}
ADAPTERS = {'src/runtime/deadline_supervision.rs': {249: 'Some(ObservationScope::Managed(_))=>unreachable!("no '
                                              'managed runtime in this fixture"),',
                                         514: 'super::simulated_interrupt().await',
                                         515: '}'},
 'src/runtime/control_outcome.rs': {188: 'impl NativeControlScope {',
                                    395: '// I/O input is already available in the fixture.'},
 'src/runtime/batch_io.rs': {322: 'impl OwnedBatchIo {', 349: '}'}}
MODULES = {}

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
    with tempfile.TemporaryDirectory(prefix="m338e-metrage-arret-") as dirname:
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
#![allow(dead_code, unused_imports, unused_variables, private_interfaces)]
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::future::{pending, ready};
use std::io;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, oneshot, watch},
    time::{Instant, timeout},
};
use uuid::Uuid;
mod provider_activity {
    use super::*;
    #[derive(Clone, Default)]
    pub struct StdoutTap(pub Arc<Mutex<Vec<Vec<u8>>>>);
    impl StdoutTap {
        pub async fn send(&self, b: &[u8]) {
            self.0.lock().unwrap().push(b.to_vec());
        }
    }
}
include!("src/runtime.rs");
#[path = "src/runtime/observation.rs"]
mod observation;
#[path = "src/runtime/terminal.rs"]
mod terminal;
#[derive(Clone)]
struct ContainerObservation;
mod managed {
    pub(super) struct BatchObservationScope;
    pub(super) struct NativeBatchTerminal;
    impl NativeBatchTerminal {
        pub fn observed(&self) -> &super::ContainerObservation {
            unreachable!()
        }
    }
}
#[derive(Clone)]
struct Runtime {
    kind: RuntimeKind,
    reads: Arc<Mutex<VecDeque<Result<RuntimeState>>>>,
}
struct CreatedInstance {
    kind: RuntimeKind,
    target: String,
}
impl Runtime {
    async fn inspect_target(&self, _: &str) -> Result<RuntimeState> {
        self.reads
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(anyhow::anyhow!("observation unavailable")))
    }
}
fn run<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async {
            timeout(Duration::from_secs(8), future)
                .await
                .expect("test deadline")
        })
}
fn terminal_value() -> RuntimeState {
    RuntimeState {
        status: "exited".into(),
        running: false,
        started_at: "2027-01-01T10:00:00Z".into(),
        finished_at: "2027-01-01T10:00:03Z".into(),
        exit_code: 0,
        oom_killed: false,
    }
}
fn direct(samples: Vec<Result<RuntimeState>>) -> Arc<supervisor::WorkObservation> {
    let runtime = Runtime {
        kind: RuntimeKind::Docker,
        reads: Arc::new(Mutex::new(samples.into())),
    };
    supervisor::WorkObservation::for_direct(
        &runtime,
        &CreatedInstance {
            kind: RuntimeKind::Docker,
            target: "job".into(),
        },
    )
    .unwrap()
}
thread_local! {static INTERRUPT:std::cell::Cell<u8>=const{std::cell::Cell::new(0)};}
async fn simulated_interrupt() -> io::Result<()> {
    match INTERRUPT.with(|v| v.get()) {
        1 => Ok(()),
        2 => Err(io::Error::other("test callback failure")),
        _ => pending().await,
    }
}
mod batch_io {
    use super::*;
    use std::{fmt, process::ExitStatus};
    include!("src/runtime/batch_io.rs");
    #[derive(Debug)]
    pub struct BatchIoCollected;
    pub enum BatchIoCollectError {
        NoRuntime,
        Unavailable,
    }
    pub struct OwnedBatchIo {
        events: mpsc::Receiver<BatchIoEvent>,
        requests: watch::Sender<Requests>,
        collected: bool,
        ready: bool,
        result: Option<BatchIoCollectError>,
    }
    impl OwnedBatchIo {
        pub fn pair() -> (Self, mpsc::Sender<BatchIoEvent>) {
            let (tx, rx) = mpsc::channel(10);
            let (requests, _) = watch::channel(Requests::default());
            (
                Self {
                    events: rx,
                    requests,
                    collected: false,
                    ready: true,
                    result: None,
                },
                tx,
            )
        }
        pub fn unavailable(failure: BatchIoCollectError) -> Self {
            let mut io = Self::pair().0;
            io.result = Some(failure);
            io
        }
        fn start_if_possible(&self) -> Result<()> {
            ensure!(self.ready, "source unavailable");
            Ok(())
        }
        pub fn requested(&self) -> (bool, Option<Instant>) {
            let now = *self.requests.borrow();
            (now.kill_transport, now.drain_started)
        }
        pub async fn collect(&mut self) -> Result<BatchIoCollected, BatchIoCollectError> {
            match self.result.take() {
                Some(e) => Err(e),
                None => Ok(BatchIoCollected),
            }
        }
    }
    struct Broken {
        prefix: Option<Vec<u8>>,
    }
    impl AsyncRead for Broken {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<io::Result<()>> {
            if let Some(b) = self.prefix.take() {
                buf.put_slice(&b);
                std::task::Poll::Ready(Ok(()))
            } else {
                std::task::Poll::Ready(Err(io::Error::other("interrupted")))
            }
        }
    }
    #[test]
    fn failed_read_preserves_the_known_prefix_and_counts_only_received_bytes() {
        run(async {
            let source = || Broken {
                prefix: Some("été".as_bytes().to_vec()),
            };
            let n = source().prefix.as_ref().unwrap().len();
            let result = capture(Some(source()), 3).await;
            assert_eq!(result.capture.total_bytes, n as u64);
            assert_eq!(result.capture.bytes, "été".as_bytes()[..3]);
            assert!(result.capture.truncated && result.error.is_some() && !result.eof);
            let mut result = empty_capture(3);
            assert!(!capture_retained(&mut Some(source()), &mut result, 3).await);
            assert_eq!(result.capture.total_bytes, n as u64);
            assert!(result.error.is_some() && !result.eof);
            let mut missing = empty_capture(4);
            assert!(!capture_retained(&mut None::<io::Cursor<Vec<u8>>>, &mut missing, 4).await);
            assert!(missing.error.is_some());
            let plain = capture(None::<io::Cursor<Vec<u8>>>, 4).await;
            assert!(!plain.eof && plain.error.is_some() && plain.capture.bytes.is_empty());
            assert!(capture_stream(source(), 4).await.is_err());
        })
    }
    #[test]
    fn ordinary_tapped_and_retained_paths_keep_identical_counts_on_partial_chunks() {
        run(async {
            for n in [0, 1, 16_383, 16_384, 16_385, 40_000] {
                let payload = (0..n).map(|p| (p % 251) as u8).collect::<Vec<_>>();
                for limit in [0, 1, 16_384, n, 50_000] {
                    let cursor = || io::Cursor::new(payload.clone());
                    let tap = provider_activity::StdoutTap::default();
                    let a = capture_stream_tapped(cursor(), limit, Some(tap.clone()))
                        .await
                        .unwrap();
                    let b = capture_stream_tapped(cursor(), limit, None).await.unwrap();
                    let c = capture(Some(cursor()), limit).await;
                    assert!(c.eof && c.error.is_none());
                    let mut d = empty_capture(limit);
                    assert!(capture_retained(&mut Some(cursor()), &mut d, limit).await);
                    assert!(d.eof);
                    for out in [&a, &b, &c.capture, &d.capture] {
                        assert_eq!(out.total_bytes, n as u64);
                        assert_eq!(out.truncated, n > limit);
                        assert_eq!(out.bytes, payload[..limit.min(n)]);
                    }
                    assert_eq!(tap.0.lock().unwrap().concat(), payload);
                }
            }
        });
    }
    #[test]
    fn local_event_queue_coalesces_faults_and_keeps_first_drain_instant() {
        run(async {
            let (mut io, t) = OwnedBatchIo::pair();
            let mut sent = false;
            fault(&t, &mut sent);
            fault(&t, &mut sent);
            assert!(sent);
            assert!(matches!(io.wait_event().await, BatchIoEvent::Fault));
            assert!(io.events.try_recv().is_err());
            io.begin_drain();
            let first = io.requested().1.unwrap();
            io.request_transport_kill();
            io.begin_drain();
            assert_eq!(io.requested(), (true, Some(first)));
            io.ready = false;
            assert!(matches!(io.wait_event().await, BatchIoEvent::Fault));
            io.collected = true;
            assert!(matches!(io.wait_event().await, BatchIoEvent::OwnerFinished));
            until(Some(Instant::now())).await;
            assert!(
                timeout(Duration::from_millis(5), until(None))
                    .await
                    .is_err()
            );
        })
    }
}
mod supervisor {
    include!("src/runtime/deadline_supervision.rs");
}
use batch_io::{BatchIoEvent, OwnedBatchIo};
use supervisor::{Cause, CauseLatch, NativeStop, Notification, NotificationState, Supervisor};
fn stop(ok: bool, outer: bool) -> NativeStop {
    NativeStop {
        observed_stopped: ok,
        evidence: None,
        errors: if ok {
            Vec::new()
        } else {
            vec![anyhow::anyhow!("not stopped")]
        },
        moved_outer_fallback: outer,
    }
}
#[test]
fn runtime_exit_checks_status_order_and_independent_millisecond_offsets() {
    let base = terminal_value();
    let result = serde_json::to_value(&base).unwrap();
    assert_eq!(result["ExitCode"], 0);
    let parsed = parse_runtime_state(&serde_json::to_vec(&result).unwrap()).unwrap();
    assert!(parsed.has_started());
    parsed.validate_terminal(RuntimeKind::Docker).unwrap();
    let alt = json!({"status":"stopped","running":false,"startedAt":"2027-01-01T10:00:00Z","finishedAt":"2027-01-01T11:00:00+01:00","exitCode":1,"oomKilled":false});
    let stopped = parse_runtime_state(&serde_json::to_vec(&alt).unwrap()).unwrap();
    stopped.validate_terminal(RuntimeKind::Podman).unwrap();
    assert!(stopped.validate_terminal(RuntimeKind::Docker).is_err());
    for (k, v) in [
        ("Status", json!("running")),
        ("Running", json!(true)),
        ("ExitCode", json!(-1)),
        ("StartedAt", json!("missing")),
        ("FinishedAt", json!("missing")),
        ("StartedAt", json!("1970-01-01T00:00:00Z")),
        ("FinishedAt", json!("2027-01-01T09:59:59Z")),
    ] {
        let mut row = result.clone();
        row[k] = v;
        assert!(
            parse_runtime_state(&serde_json::to_vec(&row).unwrap())
                .unwrap()
                .validate_terminal(RuntimeKind::Docker)
                .is_err()
        );
    }
    assert!(parse_runtime_state(b"{}").is_err());
}
use serde_json::json;
#[test]
fn repeated_inspections_preserve_the_same_terminal_and_do_not_repeat_stop() {
    run(async {
        let work = direct(vec![Ok(terminal_value()), Ok(terminal_value())]);
        assert!(!work.terminal_proven());
        assert!(work.terminal_evidence().is_none());
        work.inspect().await.unwrap();
        assert!(work.terminal_proven());
        assert!(work.terminal_evidence().is_some());
        work.inspect().await.unwrap();
        assert_eq!(supervisor::outer_fallback_decision(&work, None), Some(true));
        assert!(
            supervisor::resolve_outer_fallback(Some(true), || async {
                panic!("fallback repeated")
            })
            .await
        );
        assert!(
            !supervisor::resolve_outer_fallback(Some(false), || async {
                panic!("failure repeated")
            })
            .await
        );
        assert!(supervisor::resolve_outer_fallback(None, || async { true }).await);
        let fresh = direct(vec![]);
        assert_eq!(supervisor::outer_fallback_decision(&fresh, None), None);
        for (good, moved, result) in [
            (true, true, Some(true)),
            (false, true, Some(false)),
            (false, false, None),
        ] {
            assert_eq!(
                supervisor::outer_fallback_decision(&fresh, Some(&stop(good, moved))),
                result
            );
        }
        assert!(
            supervisor::WorkObservation::new(None)
                .inspect()
                .await
                .is_err()
        );
    });
}
#[test]
fn later_contradictions_are_distinct_from_a_missing_first_read() {
    run(async {
        let base = terminal_value();
        for val in [
            RuntimeState {
                running: true,
                ..base.clone()
            },
            RuntimeState {
                status: "stopped".into(),
                ..base.clone()
            },
            RuntimeState {
                started_at: "2027-01-01T10:00:01Z".into(),
                ..base.clone()
            },
            RuntimeState {
                finished_at: "2027-01-01T10:00:04Z".into(),
                ..base.clone()
            },
            RuntimeState {
                exit_code: 1,
                ..base.clone()
            },
            RuntimeState {
                oom_killed: true,
                ..base.clone()
            },
        ] {
            let work = direct(vec![Ok(base.clone()), Ok(val), Ok(base.clone())]);
            work.inspect().await.unwrap();
            assert!(work.terminal_proven());
            assert!(work.inspect().await.is_err());
            assert!(!work.terminal_proven());
            assert!(work.terminal_evidence().is_none());
            assert!(work.inspect().await.is_err());
        }
        let w = direct(vec![
            Err(anyhow::anyhow!("first read")),
            Ok(base.clone()),
            Err(anyhow::anyhow!("later read")),
        ]);
        assert!(w.inspect().await.is_err());
        assert!(!w.terminal_proven());
        w.inspect().await.unwrap();
        assert!(w.terminal_proven());
        assert!(w.inspect().await.is_err());
        assert!(!w.terminal_proven());
    })
}
#[test]
fn e004_two_equal_terminal_instants_in_different_offsets_are_not_a_contradiction() {
    run(async {
        let a = terminal_value();
        let b = RuntimeState {
            started_at: "2027-01-01T11:00:00+01:00".into(),
            finished_at: "2027-01-01T10:00:03.000000000Z".into(),
            ..a.clone()
        };
        a.validate_terminal(RuntimeKind::Docker).unwrap();
        b.validate_terminal(RuntimeKind::Docker).unwrap();
        assert_eq!(
            chrono::DateTime::parse_from_rfc3339(&a.started_at).unwrap(),
            chrono::DateTime::parse_from_rfc3339(&b.started_at).unwrap()
        );
        assert_eq!(
            chrono::DateTime::parse_from_rfc3339(&a.finished_at).unwrap(),
            chrono::DateTime::parse_from_rfc3339(&b.finished_at).unwrap()
        );
        let w = direct(vec![Ok(a), Ok(b)]);
        w.inspect().await.unwrap();
        assert!(w.terminal_proven());
        assert!(
            w.inspect().await.is_ok() && w.terminal_proven(),
            "equal instants with +01:00 and explicit nanoseconds invalidated an observed completion"
        );
    })
}
#[test]
fn notification_is_issued_once_across_duplicate_concurrent_requests() {
    run(async {
        for ok in [true, false] {
            let state = Arc::new(Notification::new());
            let calls = Arc::new(AtomicUsize::new(0));
            let n = calls.clone();
            let slot = state.clone();
            let (sent, rx) = oneshot::channel();
            let (release, wait) = oneshot::channel();
            let work = tokio::spawn(async move {
                let mut sent = Some(sent);
                let mut wait = Some(wait);
                slot.notify(terminal_value(), &mut move |_| {
                    n.fetch_add(1, Ordering::SeqCst);
                    let tx = sent.take().unwrap();
                    let reply = wait.take().unwrap();
                    async move {
                        tx.send(()).unwrap();
                        reply.await.unwrap();
                        ensure!(ok, "unavailable");
                        Ok(())
                    }
                })
                .await
            });
            rx.await.unwrap();
            assert_eq!(state.get(), NotificationState::Engaged);
            assert!(
                state
                    .notify(terminal_value(), &mut |_| async {
                        panic!("duplicate call")
                    })
                    .await
                    .is_err()
            );
            release.send(()).unwrap();
            assert_eq!(work.await.unwrap().is_ok(), ok);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(
                state.get(),
                if ok {
                    NotificationState::Succeeded
                } else {
                    NotificationState::Failed
                }
            );
            assert!(
                state
                    .notify(terminal_value(), &mut |_| async {
                        panic!("duplicate after finish")
                    })
                    .await
                    .is_err()
            );
        }
    })
}
#[test]
fn one_cause_is_retained_and_the_running_callback_reaches_its_own_result() {
    run(async {
        let (io, _tx) = OwnedBatchIo::pair();
        let latch = CauseLatch::default();
        let n = Arc::new(AtomicUsize::new(0));
        let done = n.clone();
        let continue_work = n.clone();
        let mut s = Supervisor::new(
            io,
            Instant::now() + Duration::from_secs(5),
            latch.clone(),
            async move {
                done.fetch_add(1, Ordering::SeqCst);
                stop(true, false)
            },
        );
        let first = latch.clone();
        let op = async move {
            first.latch(Cause::OperationFailure);
            first.latch(Cause::IoFailure);
            while continue_work.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
            42
        };
        tokio::pin!(op);
        assert_eq!(s.drive(op.as_mut()).await, 42);
        s.finish_stop().await;
        s.finish_stop().await;
        assert_eq!(latch.get(), Some(Cause::OperationFailure));
        assert_eq!(n.load(Ordering::SeqCst), 1);
        assert!(s.stop_result.unwrap().observed_stopped);
        assert!(!s.io.requested().0);
        assert!(s.io.requested().1.is_some());
    })
}
#[test]
fn interrupt_and_failed_transport_are_reported_without_sending_any_process_signal() {
    for input in [1, 2] {
        run(async {
            INTERRUPT.with(|v| v.set(input));
            let (io, _tx) = OwnedBatchIo::pair();
            let latch = CauseLatch::default();
            let mut s = Supervisor::new(
                io,
                Instant::now() + Duration::from_secs(1),
                latch.clone(),
                ready(stop(true, false)),
            );
            let op = async {
                while latch.get().is_none() {
                    tokio::task::yield_now().await;
                }
            };
            tokio::pin!(op);
            s.drive(op.as_mut()).await;
            s.finish_stop().await;
            INTERRUPT.with(|v| v.set(0));
            assert_eq!(latch.get(), Some(Cause::Interrupted));
            assert_eq!(s.errors.len(), 1);
            assert!(s.io.requested().0);
            assert!(s.stop_result.unwrap().observed_stopped);
        });
    }
}
#[test]
fn missing_exit_broken_pipe_and_real_exit_are_accounted_separately() {
    use std::os::unix::process::ExitStatusExt;
    for v in [0, 1, 2, 3] {
        run(async {
            let (io, tx) = OwnedBatchIo::pair();
            let latch = CauseLatch::default();
            let mut s = Supervisor::new(
                io,
                Instant::now() + Duration::from_secs(1),
                latch.clone(),
                ready(stop(false, false)),
            );
            match v {
                0 => tx
                    .send(BatchIoEvent::Exited(Ok(
                        std::process::ExitStatus::from_raw(0),
                    )))
                    .await
                    .unwrap(),
                1 => tx.send(BatchIoEvent::Fault).await.unwrap(),
                2 => tx
                    .send(BatchIoEvent::Exited(Err(Arc::new(io::Error::other(
                        "wait",
                    )))))
                    .await
                    .unwrap(),
                _ => {}
            }
            drop(tx);
            s.wait_attach().await;
            assert!(s.attached_exit());
            s.finish_stop().await;
            if v == 0 {
                assert!(!s.closing());
                assert!(s.stop_result.is_none());
            } else {
                assert_eq!(latch.get(), Some(Cause::IoFailure));
                assert!(s.io.requested().0);
                assert!(!s.stop_result.unwrap().observed_stopped);
            }
        });
    }
}
#[test]
fn a_deadline_emits_one_trace_and_preserves_a_late_successful_completion() {
    run(async {
        let (sink, mut read) = observation::ObservationCollector::bounded(4).unwrap();
        let scope = sink.operation(Uuid::from_u128(2));
        let (io, _tx) = OwnedBatchIo::pair();
        let limit = Instant::now() + Duration::from_millis(8);
        let latch = CauseLatch::default();
        let mut s = Supervisor::new(io, limit, latch.clone(), ready(stop(true, true)))
            .with_observation(Some(scope.clone()));
        let op = async {
            tokio::time::sleep(Duration::from_millis(35)).await;
            "completed"
        };
        tokio::pin!(op);
        assert_eq!(s.drive(op.as_mut()).await, "completed");
        s.finish_stop().await;
        assert_eq!(latch.get(), Some(Cause::Deadline));
        let reported = read.try_recv().unwrap();
        assert_eq!(reported.phase, observation::Phase::DeadlineObservedByPoller);
        assert!(reported.elapsed_ns >= reported.planned_deadline_ns.unwrap());
        assert!(read.try_recv().is_none());
        s.operation_failed(anyhow::anyhow!("late write"));
        assert_eq!(latch.get(), Some(Cause::Deadline));
        assert_eq!(s.errors.len(), 1);
        assert!(s.stop_result.is_some());
    });
}
#[test]
fn bounded_observation_queue_preserves_first_loss_across_recovery() {
    use observation::*;
    for n in [0, 4097] {
        assert!(ObservationCollector::bounded(n).is_err());
    }
    let (sink, mut reader) = ObservationCollector::bounded(1).unwrap();
    let s = sink.operation(Uuid::from_u128(7));
    record(&None, Phase::Submitted);
    s.event(Phase::Submitted);
    assert!(!reader.lost());
    s.event(Phase::StopRequested);
    assert!(reader.lost());
    assert_eq!(reader.try_recv().unwrap().phase, Phase::Submitted);
    record(&Some(s.clone()), Phase::OperationReturnedOk);
    assert_eq!(reader.try_recv().unwrap().phase, Phase::OperationReturnedOk);
    assert!(reader.lost());
    let (sink, mut clear) = ObservationCollector::bounded(4096).unwrap();
    sink.operation(Uuid::from_u128(8)).at(
        Phase::DeadlineArmed,
        Some(Instant::now() - Duration::from_secs(1)),
    );
    assert!(clear.lost());
    let r = clear.try_recv().unwrap();
    assert!(r.planned_deadline_ns.is_none());
    assert_eq!(r.phase, Phase::DeadlineArmed);
}
mod closing {
    use super::*;
    use tokio::{task::JoinHandle, time::timeout_at};
    include!("src/provider_activity/session.rs");
    #[test]
    fn producer_join_distinguishes_normal_exit_cancellation_and_the_deadline() {
        run(async {
            let normal = SessionTask::new(tokio::spawn(async { 72 }));
            assert_eq!(
                normal
                    .drain(Duration::from_secs(2), Duration::from_secs(1))
                    .await,
                Ok(72)
            );
            let handle = tokio::spawn(pending::<u8>());
            handle.abort();
            let cancelled = SessionTask::new(handle);
            assert_eq!(
                cancelled
                    .drain(Duration::from_secs(1), Duration::from_millis(200))
                    .await,
                Err(DrainError::Cancelled)
            );
            let late = SessionTask::new(tokio::spawn(pending::<u8>()));
            assert_eq!(
                late.drain(Duration::from_secs(1), Duration::from_secs(2))
                    .await,
                Err(DrainError::Deadline)
            );
            let no_time = SessionTask::new(tokio::spawn(async { 10 }));
            assert_eq!(
                no_time.drain(Duration::ZERO, Duration::ZERO).await,
                Err(DrainError::Unconfirmed)
            );
        })
    }
}
mod lifecycle {
    use super::*;
    use anyhow::Result;
    use std::sync::MutexGuard;
    use std::{any::Any, fmt};
    use uuid::Uuid;
    #[derive(Debug)]
    struct CliEvidence(batch_io::BatchIoCollected);
    impl fmt::Display for CliEvidence {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("retained")
        }
    }
    struct Ledger {
        unknown: bool,
        emitted: bool,
        settled: bool,
        io: Option<Arc<tokio::sync::Mutex<batch_io::OwnedBatchIo>>>,
    }
    struct ScopeInner {
        id: Uuid,
        ledger: Mutex<Ledger>,
    }
    include!("src/runtime/control_outcome.rs");
    fn sample(
        settled: bool,
        emitted: bool,
        unknown: bool,
        io: Option<OwnedBatchIo>,
    ) -> NativeControlScope {
        NativeControlScope(Arc::new(ScopeInner {
            id: Uuid::from_u128(7),
            ledger: Mutex::new(Ledger {
                settled,
                emitted,
                unknown,
                io: io.map(|v| Arc::new(tokio::sync::Mutex::new(v))),
            }),
        }))
    }
    #[test]
    fn an_unconfirmed_terminal_value_stays_distinct_from_a_collected_result() {
        let empty = sample(true, false, false, None);
        assert!(matches!(
            empty.finish(Ok(3)),
            NativeRuntimeOutcome::NoChild { result: Ok(3), .. }
        ));
        let complete = sample(true, true, false, None);
        assert!(matches!(
            complete.finish(Ok(3)),
            NativeRuntimeOutcome::Collected { result: Ok(3), .. }
        ));
        for (io, expected) in [
            (Some(OwnedBatchIo::pair().0), NativeIoPhase::Collected),
            (None, NativeIoPhase::Pending),
            (
                Some(OwnedBatchIo::unavailable(
                    batch_io::BatchIoCollectError::NoRuntime,
                )),
                NativeIoPhase::Pending,
            ),
            (
                Some(OwnedBatchIo::unavailable(
                    batch_io::BatchIoCollectError::Unavailable,
                )),
                NativeIoPhase::Unknown,
            ),
        ] {
            let p = sample(false, true, false, io);
            let NativeRuntimeOutcome::Uncollected(mut call) =
                p.finish(Err::<u8, _>(anyhow::anyhow!("initial failed call")))
            else {
                panic!()
            };
            assert_eq!(call.phase(), NativeIoPhase::Pending);
            assert!(call.cause().is_some());
            let done = run(call.collect());
            assert_eq!(call.phase(), expected);
            if expected == NativeIoPhase::Collected {
                assert!(matches!(
                    done,
                    NativeCollectionOutcome::Collected { result: Err(_), .. }
                ));
                assert!(call.cause().is_none());
                assert!(matches!(
                    run(call.collect()),
                    NativeCollectionOutcome::PendingOrUnknown
                ));
            } else {
                assert!(matches!(done, NativeCollectionOutcome::PendingOrUnknown));
                assert!(call.cause().is_some());
            }
        }
        let u = sample(true, true, true, None);
        let NativeRuntimeOutcome::Uncollected(mut call) = u.finish(Ok(42)) else {
            panic!()
        };
        assert_eq!(call.phase(), NativeIoPhase::Unknown);
        assert!(matches!(
            run(call.collect()),
            NativeCollectionOutcome::PendingOrUnknown
        ));
    }
}
#[test]
fn only_transport_end_becomes_normal_after_confirmed_completion() {
    use terminal::{TerminalEnd::*, TransportIssue::*};
    assert_eq!(End(RuntimeStreamEnded).reason(true), None);
    assert!(End(RuntimeStreamEnded).reason(false).is_some());
    for issue in [
        End(PhysicalDisconnected),
        End(OperatorStop),
        ExternalSignal,
        Deadline,
        Failure("capture error".into()),
    ] {
        assert!(issue.reason(true).is_some_and(|s| !s.is_empty()));
    }
}
#[test]
fn an_already_observed_completion_wins_over_the_deadline_while_the_writer_finishes() {
    run(async {
        let work = direct(vec![
            Ok(RuntimeState {
                running: true,
                status: "running".into(),
                ..terminal_value()
            }),
            Ok(terminal_value()),
        ]);
        assert!(work.inspect().await.unwrap().running);
        assert!(!work.terminal_proven());
        work.inspect().await.unwrap();
        assert!(work.terminal_proven());
        let (io, _sender) = OwnedBatchIo::pair();
        let mut owner = Supervisor::new(
            io,
            Instant::now() + Duration::from_millis(5),
            CauseLatch::default(),
            ready(stop(true, true)),
        )
        .with_work(work);
        let op = tokio::time::sleep(Duration::from_millis(18));
        tokio::pin!(op);
        owner.drive(op.as_mut()).await;
        assert!(!owner.closing());
        assert!(owner.stop_result.is_none());
        assert!(!owner.io.requested().0);
    })
}
#[test]
fn untraced_deadline_still_stops_once_after_collection_and_client_result_is_joined() {
    run(async {
        let (io, tx) = OwnedBatchIo::pair();
        let latch = CauseLatch::default();
        let mut owner = Supervisor::new(
            io,
            Instant::now() + Duration::from_millis(4),
            latch.clone(),
            ready(stop(true, false)),
        );
        let op = async {
            while latch.get().is_none() {
                tokio::task::yield_now().await;
            }
        };
        tokio::pin!(op);
        owner.drive(op.as_mut()).await;
        owner.finish_stop().await;
        assert_eq!(latch.get(), Some(Cause::Deadline));
        tx.send(BatchIoEvent::OwnerFinished).await.unwrap();
        owner.wait_attach().await;
        let finishing = tokio::time::sleep(Duration::from_millis(5));
        tokio::pin!(finishing);
        owner.drive(finishing.as_mut()).await;
        assert_eq!(owner.cause.get(), Some(Cause::Deadline));
        assert!(owner.attached_exit());
        assert!(owner.stop_result.unwrap().observed_stopped);
    })
}
'''

if __name__ == '__main__':
    sys.exit(main())
