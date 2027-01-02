"""Offline branch tests against the checked-out AI-Guard Rust code: compteurs.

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
DEPS_NEEDED = ['serde', 'serde_json', 'sha2', 'hex', 'uuid', 'rusqlite', 'tempfile']
SPANS = {'src/persistent_session/mod.rs': [(67, 67),
                                   (232, 337),
                                   (528, 546),
                                   (571, 599),
                                   (648, 664),
                                   (739, 811),
                                   (1219, 1300),
                                   (1390, 1412),
                                   (1431, 1470),
                                   (1528, 1558),
                                   (2135, 2220)],
 'src/persistent_session/store.rs': [(34, 35),
                                     (279, 288),
                                     (350, 496),
                                     (684, 803),
                                     (871, 1333),
                                     (1415, 1450),
                                     (1640, 1688),
                                     (1935, 2000),
                                     (2053, 2112)]}
ADAPTERS = {'src/persistent_session/mod.rs': {1218: 'impl Manager { fn execute(&self, '
                                         'rec:PersistentSessionRecordV1, '
                                         'argv:&[String],timeout_secs:u64,now_ms:i64)->Result<PersistentSessionExecResultV1,PersistentSessionError>{let '
                                         'session_id=rec.session_id; let '
                                         'caller_principal_id="fixture"; let workdir="/sample";',
                                   1389: 'fn '
                                         'detach(&self,rec:PersistentSessionRecordV1,now_ms:i64)->Result<PersistentSessionRecordV1,PersistentSessionError>{let '
                                         'session_id=rec.session_id; let '
                                         'caller_principal_id="fixture";',
                                   1430: 'fn '
                                         'attach(&self,rec:PersistentSessionRecordV1,now_ms:i64)->Result<PersistentSessionRecordV1,PersistentSessionError>{let '
                                         'session_id=rec.session_id; let '
                                         'caller_principal_id="fixture";',
                                   1527: 'fn '
                                         'stop(&self,rec:PersistentSessionRecordV1,remove_workspace_volume:bool,now_ms:i64)->Result<PersistentSessionRecordV1,PersistentSessionError>{let '
                                         'session_id=rec.session_id; let '
                                         'caller_principal_id="fixture";',
                                   2221: '}'},
 'src/persistent_session/store.rs': {278: 'impl Database {',
                                     497: '}',
                                     683: 'impl Table {',
                                     1451: '}',
                                     1639: 'const SCHEMA:&str=r#"',
                                     1689: '"#;'}}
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-compteurs-") as dirname:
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
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Barrier, Mutex};
use std::{fmt, path::Path, time::Duration};
use uuid::Uuid;
mod observability {
    pub fn gateway_warn_with(_s: &str, _group: Option<&str>, _unused: Option<()>) {}
}
include!("src/persistent_session/mod.rs");
use PersistentSessionStateV1::*;
type Error = PersistentSessionError;
type Session = PersistentSessionRecordV1;
type Quota = PersistentSessionQuotaV1;
fn uid(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
struct Table {
    conn: Mutex<Connection>,
    tenant_id: String,
}
struct Database {
    table: Table,
    after_snapshot: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    fail_before: BTreeSet<Uuid>,
    fail_after: BTreeSet<Uuid>,
}
mod rows {
    use super::*;
    include!("src/persistent_session/store.rs");
    impl Database {
        pub(super) fn open(path: &Path) -> Self {
            let c = Connection::open(path).unwrap();
            c.execute_batch(SCHEMA).unwrap();
            Self {
                table: Table {
                    conn: Mutex::new(c),
                    tenant_id: "sample".into(),
                },
                after_snapshot: Mutex::new(None),
                fail_before: BTreeSet::new(),
                fail_after: BTreeSet::new(),
            }
        }
        fn open_existing_tenant(&self, _: &str) -> Result<Option<&Table>, Error> {
            Ok(Some(&self.table))
        }
        fn open_or_create_tenant(&self, _: &str) -> Result<&Table, Error> {
            Ok(&self.table)
        }
        pub(super) fn insert(&self, rec: &Session, quota: Quota) -> Result<(), Error> {
            self.table.reserve_and_insert(rec, quota)
        }
        pub(super) fn log(&self) -> Vec<PersistentSessionAuditEventV1> {
            self.table.list_audit_events().unwrap()
        }
        pub(super) fn list_all_active(&self) -> Result<Vec<Session>, Error> {
            let rows = self.table.list_active()?;
            if let Some(callback) = self.after_snapshot.lock().unwrap().take() {
                callback();
            }
            Ok(rows)
        }
        pub(super) fn row(&self, n: u128) -> Session {
            self.table.get_session(uid(n)).unwrap().unwrap()
        }
        pub(super) fn request(&self, n: u128, at: i64) -> Result<u64, Error> {
            self.table
                .record_exec_requested(uid(n), "fixture", "report", "/sample", at)
        }
        pub(super) fn complete(&self, n: u128, seq: u64, time: i64) -> Result<(), Error> {
            self.table
                .record_exec_completed(uid(n), "fixture", seq, "report", 0, 10, time)
        }
    }
}
struct Runtime {
    calls: Mutex<Vec<(String, String)>>,
    fail_names: BTreeSet<String>,
    stopped_names: BTreeSet<String>,
    delay_ms: u64,
    outcome: &'static str,
}
struct Output {
    exit_code: i32,
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    stderr_truncated: bool,
}
impl Runtime {
    fn effect(&self, kind: &str, name: &str) -> Result<(), Error> {
        self.calls.lock().unwrap().push((kind.into(), name.into()));
        if self.fail_names.contains(name) {
            return Err(Error::Runtime(format!("failed {name}")));
        }
        Ok(())
    }
    fn remove_volume(&self, name: &str) -> Result<(), Error> {
        self.effect("release", name)
    }
    fn is_container_running(&self, name: &str) -> Result<bool, Error> {
        Ok(!self.stopped_names.contains(name))
    }
    fn exec_in_container(
        &self,
        name: &str,
        _uid: u32,
        _gid: u32,
        _: &[String],
        _: &str,
        seconds: u64,
    ) -> Result<Output, Error> {
        self.effect(&format!("run-{seconds}"), name)?;
        if self.delay_ms > 0 {
            std::thread::sleep(Duration::from_millis(self.delay_ms));
        }
        match self.outcome {
            "timeout" => Err(Error::ExecTimedOut {
                timeout_secs: seconds,
            }),
            "error" => Err(Error::Runtime("not available".into())),
            _ => Ok(Output {
                exit_code: 2,
                stdout: "compte à jour".into(),
                stderr: "partial".into(),
                stdout_truncated: false,
                stderr_truncated: true,
            }),
        }
    }
}
struct Manager {
    store: Database,
    runtime: Runtime,
    active_cache: Mutex<BTreeMap<Uuid, Session>>,
}
impl Manager {
    fn open(file: &Path) -> Self {
        Self {
            store: Database::open(file),
            runtime: Runtime {
                calls: Mutex::new(Vec::new()),
                fail_names: Default::default(),
                stopped_names: Default::default(),
                delay_ms: 0,
                outcome: "success",
            },
            active_cache: Default::default(),
        }
    }
    fn remove_container_verified(&self, name: &str) -> Result<(), Error> {
        self.runtime.effect("stop", name)
    }
    fn add(&self, n: u128, state: PersistentSessionStateV1, last: i64, expires: i64) {
        let s = Session {
            schema_version: PERSISTENT_SESSION_SCHEMA_V1.into(),
            session_id: uid(n),
            tenant_id: "sample".into(),
            owner_principal_id: "fixture".into(),
            mission_id: None,
            image_ref: "sample:r1".into(),
            container_name: format!("unit-{n}"),
            workspace_volume: format!("volume-{n}"),
            state,
            hardening: Default::default(),
            egress: Default::default(),
            created_at_ms: 1000,
            last_activity_at_ms: last,
            expires_at_ms: expires,
            idle_timeout_secs: 60,
            exec_count: 0,
            checkpoint_count: 0,
            termination_reason: None,
            terminated_at_ms: None,
        };
        self.store
            .insert(
                &s,
                Quota {
                    max_active_sessions: 50,
                    max_total_memory_mb: 51200,
                    max_total_cpus_millicores: 50000,
                },
            )
            .unwrap();
        self.active_cache.lock().unwrap().insert(s.session_id, s);
    }
    fn one(file: &Path) -> Self {
        let fixture = Self::open(file);
        fixture.add(1, Running, 1000, 1_000_000);
        fixture
    }
    fn kinds(&self) -> Vec<String> {
        self.store.log().into_iter().map(|e| e.event_kind).collect()
    }
}
fn path() -> (tempfile::TempDir, std::path::PathBuf) {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("activity.sqlite");
    (d, p)
}
fn snapshot(n: u128, time: i64) -> PersistentSessionCheckpointV1 {
    PersistentSessionCheckpointV1 {
        checkpoint_id: uid(n + 100),
        session_id: uid(1),
        tenant_id: "sample".into(),
        generation: 0,
        archive_path: format!("checkpoint-{n}"),
        sha256: "a".repeat(64),
        size_bytes: 1234,
        created_at_ms: time,
    }
}
#[test]
fn quota_limits_are_committed_in_one_transaction_including_detached_sessions() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    m.add(2, Detached, 1000, 90000);
    let mut next = m.store.row(1);
    next.session_id = uid(3);
    next.workspace_volume = "volume-3".into();
    next.container_name = "unit-3".into();
    let exact = Quota {
        max_active_sessions: 3,
        max_total_memory_mb: 1536,
        max_total_cpus_millicores: 3000,
    };
    for q in [
        Quota {
            max_active_sessions: 2,
            ..exact
        },
        Quota {
            max_total_memory_mb: 1535,
            ..exact
        },
        Quota {
            max_total_cpus_millicores: 2999,
            ..exact
        },
    ] {
        assert!(matches!(
            m.store.insert(&next, q),
            Err(Error::QuotaExceeded(_))
        ));
        assert_eq!(m.store.list_all_active().unwrap().len(), 2);
        assert_eq!(m.kinds().len(), 2);
    }
    m.store.insert(&next, exact).unwrap();
    assert_eq!(m.store.list_all_active().unwrap().len(), 3);
    m.stop(m.store.row(2), false, 5000).unwrap();
    let mut again = next.clone();
    again.session_id = uid(4);
    again.workspace_volume = "volume-4".into();
    again.container_name = "unit-4".into();
    m.store.insert(&again, exact).unwrap();
    drop(m);
    let reopened = Manager::open(&file);
    assert_eq!(reopened.store.list_all_active().unwrap().len(), 3);
    assert_eq!(reopened.store.row(2).state, Stopped);
    assert_eq!(reopened.store.row(4).state, Running);
}
#[test]
fn two_quota_requests_for_one_remaining_slot_produce_one_row_and_one_receipt() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let n = Manager::open(&file);
    let q = Quota {
        max_active_sessions: 2,
        ..Default::default()
    };
    let barrier = Barrier::new(2);
    let input = m.store.row(1);
    let add = |db: &Database, x| {
        let row = Session {
            session_id: uid(x),
            container_name: format!("unit-{x}"),
            workspace_volume: format!("volume-{x}"),
            ..input.clone()
        };
        barrier.wait();
        db.insert(&row, q)
    };
    let (a, b) = std::thread::scope(|s| {
        let t = s.spawn(|| add(&n.store, 3));
        let a = add(&m.store, 2);
        (a, t.join().unwrap())
    });
    assert!(matches!(
        (a, b),
        (Ok(()), Err(Error::QuotaExceeded(_))) | (Err(Error::QuotaExceeded(_)), Ok(()))
    ));
    assert_eq!(m.kinds(), ["create_requested", "create_requested"]);
    assert_eq!(m.store.list_all_active().unwrap().len(), 2);
}
#[test]
fn attaching_and_detaching_reopen_with_the_latest_activity_and_reject_stale_retries() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let d = m.detach(m.store.row(1), 3000).unwrap();
    assert_eq!(d.state, Detached);
    assert!(m.detach(d.clone(), 3100).is_err());
    assert!(m.execute(d.clone(), &["sample".into()], 4, 3500).is_err());
    let running = m.attach(d, 4000).unwrap();
    assert_eq!(running.state, Running);
    assert_eq!(
        m.active_cache.lock().unwrap()[&uid(1)].last_activity_at_ms,
        4000
    );
    let original = running.clone();
    let ended = m.stop(running, true, 6000).unwrap();
    assert_eq!(ended.state, Stopped);
    assert_eq!(ended.terminated_at_ms, Some(6000));
    assert!(!m.active_cache.lock().unwrap().contains_key(&uid(1)));
    assert!(matches!(
        m.detach(original, 7000),
        Err(Error::InvalidState {
            operation: "detach",
            from: "stopped"
        })
    ));
    assert!(m.attach(ended, 7000).is_err());
    assert_eq!(
        m.kinds(),
        [
            "create_requested",
            "detached",
            "attached",
            "stop_requested",
            "stopped"
        ]
    );
    drop(m);
    let n = Manager::open(&file);
    assert_eq!(n.store.row(1).state, Stopped);
    assert_eq!(n.store.row(1).last_activity_at_ms, 4000);
}
#[test]
fn unexpected_runtime_end_at_reattach_updates_the_record_without_a_false_success() {
    let (_dir, file) = path();
    let mut m = Manager::one(&file);
    let row = m.detach(m.store.row(1), 3000).unwrap();
    m.runtime.stopped_names.insert(row.container_name.clone());
    assert!(matches!(m.attach(row, 4000), Err(Error::Runtime(_))));
    let terminal = m.store.row(1);
    assert_eq!(terminal.state, Stopped);
    assert_eq!(
        terminal.termination_reason.as_deref(),
        Some("container_exited_unexpectedly")
    );
    assert!(!m.active_cache.lock().unwrap().contains_key(&uid(1)));
}
#[test]
fn bounded_execution_returns_the_complete_result_or_a_separate_unconfirmed_event() {
    let (_dir, file) = path();
    let mut m = Manager::one(&file);
    let program = vec!["report".into()];
    for (i, duration, expected) in [(1, 0, 1), (2, 30, 30), (3, 9999, 600)] {
        let r = m
            .execute(m.store.row(1), &program, duration, 3000 + i)
            .unwrap();
        assert_eq!(r.exec_seq, i as u64);
        assert_eq!(
            (r.exit_code, r.stdout.as_str(), r.stderr.as_str()),
            (2, "compte à jour", "partial")
        );
        assert!(!r.stdout_truncated && r.stderr_truncated);
        assert_eq!(
            m.runtime.calls.lock().unwrap().last().unwrap().0,
            format!("run-{expected}")
        );
    }
    for (i, reason) in ["timeout", "error"].into_iter().enumerate() {
        m.runtime.outcome = reason;
        let r = m.execute(m.store.row(1), &program, 9, 5000 + i as i64);
        assert!(r.is_err());
        let log = m.store.log();
        let last = log.last().unwrap();
        assert_eq!(last.event_kind, "exec_unconfirmed");
        assert!(last.detail.contains(if reason == "timeout" {
            "reason=timed_out"
        } else {
            "reason=engine_error"
        }));
    }
    assert_eq!(m.store.row(1).exec_count, 5);
    drop(m);
    let n = Manager::open(&file);
    assert_eq!(
        n.kinds().iter().filter(|s| *s == "exec_completed").count(),
        3
    );
    assert_eq!(
        n.kinds()
            .iter()
            .filter(|s| *s == "exec_unconfirmed")
            .count(),
        2
    );
}
#[test]
fn archived_bytes_only_count_once_on_duplicate_completion_and_interleaved_checkpoints() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let first = snapshot(1, 12_000);
    let second = snapshot(2, 14_000);
    for cp in [&first, &second] {
        m.store
            .record_checkpoint_requested(
                "sample",
                uid(1),
                "fixture",
                cp.checkpoint_id,
                cp.created_at_ms,
            )
            .unwrap();
    }
    assert_eq!(
        m.store
            .record_checkpoint_completed(&second, "fixture")
            .unwrap(),
        1
    );
    assert_eq!(
        m.store
            .record_checkpoint_completed(&first, "fixture")
            .unwrap(),
        2
    );
    assert!(
        m.store
            .record_checkpoint_completed(&first, "fixture")
            .is_err()
    );
    assert_eq!(m.store.row(1).checkpoint_count, 2);
    assert_eq!(m.store.row(1).last_activity_at_ms, 14_000);
    drop(m);
    let n = Manager::open(&file);
    let c = n.store.table.conn.lock().unwrap();
    let (count, total): (i64, i64) = c
        .query_row(
            "SELECT COUNT(*),SUM(size_bytes) FROM persistent_session_checkpoints",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((count, total), (2, 2468));
    drop(c);
    assert_eq!(
        n.kinds(),
        [
            "create_requested",
            "checkpoint_requested",
            "checkpoint_requested",
            "checkpoint_completed",
            "checkpoint_completed"
        ]
    );
}
#[test]
fn later_command_completion_never_moves_the_clock_backwards() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let first = m.store.request(1, 4000).unwrap();
    let second = m.store.request(1, 6000).unwrap();
    assert_eq!((first, second), (1, 2));
    m.store.complete(1, second, 7000).unwrap();
    m.store.complete(1, first, 5000).unwrap();
    let row = m.store.row(1);
    assert_eq!(row.exec_count, 2);
    assert_eq!(row.last_activity_at_ms, 7000);
    assert_eq!(
        m.kinds(),
        [
            "create_requested",
            "exec_requested",
            "exec_requested",
            "exec_completed",
            "exec_completed"
        ]
    );
}
#[test]
fn reaper_uses_the_first_reached_bound_once_and_retries_only_the_failed_runtime_operation() {
    let (_dir, file) = path();
    let mut m = Manager::one(&file);
    m.add(2, Detached, 20_000, 61_000);
    m.add(3, Running, 1_001, 90_000);
    m.add(4, Running, 1_000, 61_000);
    let before = m.reap_expired(60_999, false).unwrap();
    assert!(before.expired_sessions.is_empty());
    m.runtime.fail_names.insert("unit-2".into());
    assert!(m.reap_expired(61_000, true).is_err());
    assert_eq!(
        m.store.row(1).termination_reason.as_deref(),
        Some("idle_timeout_expired")
    );
    assert_eq!(
        m.store.row(4).termination_reason.as_deref(),
        Some("absolute_ttl_expired")
    );
    assert_eq!(m.store.row(3).state, Running);
    assert_eq!(m.store.row(2).state, Detached);
    m.runtime.fail_names.clear();
    let retry = m.reap_expired(61_000, false).unwrap();
    assert_eq!(retry.expired_sessions, [uid(2)]);
    assert!(
        m.reap_expired(61_000, false)
            .unwrap()
            .expired_sessions
            .is_empty()
    );
    assert_eq!(
        m.store
            .log()
            .iter()
            .filter(|r| r.event_kind == "expired")
            .count(),
        3
    );
    assert_eq!(m.store.row(2).terminated_at_ms, Some(61_000));
}
#[test]
fn e005_a_completed_command_is_dated_at_its_start_even_when_the_duration_is_recorded() {
    let (_dir, file) = path();
    let mut m = Manager::one(&file);
    m.runtime.delay_ms = 22;
    let r = m
        .execute(m.store.row(1), &["report".into()], 2, 2000)
        .unwrap();
    assert!(r.duration_ms >= 22);
    drop(m);
    let n = Manager::open(&file);
    let log = n.store.log();
    let completed = log.last().unwrap();
    assert_eq!(completed.event_kind, "exec_completed");
    assert!(
        completed
            .detail
            .contains(&format!("duration_ms={}", r.duration_ms))
    );
    let last = n.store.row(1).last_activity_at_ms;
    assert!(
        completed.created_at_ms >= 2000 + r.duration_ms as i64
            && last >= 2000 + r.duration_ms as i64,
        "request=2000ms, positive elapsed, stored completion={}ms, activity={}ms",
        completed.created_at_ms,
        last
    );
}
#[test]
fn e006_reaper_must_confirm_inactivity_after_new_activity_between_snapshot_and_expiry() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let writer = Database::open(&file);
    *m.store.after_snapshot.lock().unwrap() = Some(Box::new(move || {
        let id = writer.request(1, 60_990).unwrap();
        writer.complete(1, id, 60_999).unwrap();
    }));
    let out = m.reap_expired(61_000, false).unwrap();
    let observed = m.store.row(1);
    assert_eq!(observed.last_activity_at_ms, 60_999);
    assert!(
        out.expired_sessions.is_empty() && observed.state == Running,
        "updated at 60999ms, now 61000ms, idle timeout 60000ms, final status={:?}, expiration actions={}",
        observed.state,
        out.expired_sessions.len()
    );
}
#[test]
fn e007_a_late_request_must_not_advance_the_counter_after_a_confirmed_terminal_state() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let loaded = m.store.row(1);
    let terminated = m.stop(loaded.clone(), false, 4000).unwrap();
    assert_eq!(terminated.exec_count, 0);
    let result = m.execute(loaded, &["report".into()], 2, 4001);
    let after = m.store.row(1);
    assert_eq!(after.state, Stopped);
    assert!(
        result.is_err() && after.exec_count == 0,
        "a stale working copy recorded a new command after stop, count={}, returned_success={}",
        after.exec_count,
        result.is_ok()
    );
}
#[test]
fn e008_two_identical_end_receipts_must_not_double_the_completed_counter() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let id = m.store.request(1, 4000).unwrap();
    m.store.complete(1, id, 5000).unwrap();
    let _ = m.store.complete(1, id, 5000);
    drop(m);
    let n = Manager::open(&file);
    let log = n.store.log();
    let completed = log
        .iter()
        .filter(|r| r.event_kind == "exec_completed")
        .count();
    assert_eq!(n.store.row(1).exec_count, 1);
    assert_eq!(
        completed, 1,
        "identical result replay generated two completed events for a single request"
    );
}
#[test]
fn repeated_stop_or_expiry_does_not_publish_a_second_terminal_transition() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let first = m.stop(m.store.row(1), false, 3000).unwrap();
    let changed = m
        .store
        .record_termination(
            "sample",
            uid(1),
            Expired,
            "idle_timeout_expired",
            "fixture",
            5000,
        )
        .unwrap();
    assert!(!changed);
    let second = m.stop(first.clone(), false, 7000).unwrap();
    assert_eq!(first, second);
    assert_eq!(
        m.kinds().iter().filter(|n| n.as_str() == "stopped").count(),
        1
    );
    assert_eq!(m.store.row(1).terminated_at_ms, Some(3000));
}
#[test]
fn expiry_is_not_counted_when_a_concurrent_stop_already_won_the_transaction() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let writer = Database::open(&file);
    *m.store.after_snapshot.lock().unwrap() = Some(Box::new(move || {
        writer
            .record_termination("sample", uid(1), Stopped, "done", "fixture", 60000)
            .unwrap();
    }));
    let output = m.reap_expired(61000, false).unwrap();
    assert!(output.expired_sessions.is_empty());
    assert_eq!(m.store.row(1).state, Stopped);
    assert!(!m.kinds().iter().any(|k| k == "expired"));
}
#[test]
fn failed_volume_cleanup_retries_without_publishing_a_false_expiry() {
    let (_dir, file) = path();
    let mut m = Manager::one(&file);
    m.add(2, Running, 1000, 1_000_000);
    m.runtime
        .fail_names
        .extend(["volume-1".to_string(), "volume-2".to_string()]);
    assert!(m.reap_expired(61000, true).is_err());
    assert!(m.store.row(1).state.is_active() && m.store.row(2).state.is_active());
    assert!(!m.kinds().iter().any(|r| r == "expired"));
    m.runtime.fail_names.clear();
    let result = m.reap_expired(61001, true).unwrap();
    assert_eq!(result.expired_sessions.len(), 2);
    assert_eq!(m.store.row(1).state, Expired);
}

#[test]
fn stop_note_survives_reopen_in_both_history_and_last_state_at_the_character_limit() {
    for size in [0, 249, 250, 255, 256, 257] {
        let (_dir, file) = path();
        let m = Manager::one(&file);
        let note = format!("début\t{}\r\nfin", "🚀".repeat(size));
        let expected = note.chars().take(256).collect::<String>();
        assert!(
            m.store
                .record_termination("sample", uid(1), Stopped, &note, "fixture", 5600)
                .unwrap()
        );
        drop(m);
        let again = Database::open(&file);
        assert_eq!(
            again.row(1).termination_reason.as_deref(),
            Some(expected.as_str())
        );
        let log = again.log();
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].detail, expected);
    }
}
#[test]
fn stop_note_preserves_line_breaks_and_tabulation_before_applying_the_character_limit() {
    let (_dir, file) = path();
    let m = Manager::one(&file);
    let note = format!("{}\u{0007}\t\r\nend", "é".repeat(252));
    assert!(
        m.store
            .record_termination("sample", uid(1), Expired, &note, "fixture", 62000)
            .unwrap()
    );
    assert_eq!(
        m.store.row(1).termination_reason,
        Some(format!("{}\t\r\ne", "é".repeat(252)))
    );
    assert_eq!(
        m.store.log().last().unwrap().detail,
        m.store.row(1).termination_reason.unwrap()
    );
}
'''

if __name__ == '__main__':
    sys.exit(main())
