"""Offline branch tests against the checked-out AI-Guard Rust code: pool.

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
DEPS_NEEDED = ['serde', 'rusqlite', 'uuid', 'tempfile']
SPANS = {'src/aifm/warm_pool.rs': [(273, 278),
                           (297, 313),
                           (337, 343),
                           (428, 477),
                           (562, 575),
                           (578, 615),
                           (898, 907),
                           (1015, 1035),
                           (1467, 1476),
                           (1481, 1519),
                           (1534, 1650),
                           (1861, 2024),
                           (2265, 2522)]}
ADAPTERS = {'src/aifm/warm_pool.rs': {1014: 'fn schema(db:&Connection) {let schema_sql="',
                           1036: 'db.execute_batch(schema_sql).unwrap();}',
                           1466: 'impl Pool {',
                           1533: 'let (pod_name, namespace, runtime_class, resources) = {let '
                                 'record=guard.pods.get(&candidate_uid).unwrap();',
                           2025: '}'}}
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-pool-") as dirname:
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
#![allow(dead_code, private_interfaces)]
// Single local fixture. No worker, network, tenant lookup or runtime API.
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::Duration;
use uuid::Uuid;
type PodUidV1 = String;
type AttemptKey = Uuid;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct QualifiedRuntimeClassV1;
impl QualifiedRuntimeClassV1 {
    fn name(&self) -> &str {
        "test"
    }
    fn handler(&self) -> &str {
        "fixture"
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct AttemptBindingV1 {
    tenant_id: Uuid,
    mission_id: Uuid,
    attempt_id: Uuid,
    generation: u64,
    mission_kind: String,
    data_workspace_id: Option<Uuid>,
}
impl AttemptBindingV1 {
    fn key(&self) -> AttemptKey {
        self.attempt_id
    }
}
struct TrackedPodRecord {
    state: WarmPodStateV1,
    resources: PodResourceAllocationV1,
    ever_bound_tenant: Option<Uuid>,
    quota_held: bool,
    runtime_class: QualifiedRuntimeClassV1,
    pod_name: String,
    namespace: String,
}
#[derive(Debug)]
enum WarmPoolError {
    InvalidTimestamp,
    LockPoisoned,
    NoVirginPodAvailable,
    AttemptAlreadyBound,
    SpecializationFailed { pod_uid: PodUidV1 },
    PodNotFound { pod_uid: PodUidV1 },
    DurableStoreFailure(&'static str),
    TenantQuotaExceeded(&'static str),
    InvalidBinding(&'static str),
}
struct Config {
    target_admission_latency_ms: u64,
    default_tenant_quota: TenantQuotaConfigV1,
}
struct Pool {
    inner: Mutex<WarmPoolInner>,
    config: Config,
}
include!("src/aifm/warm_pool.rs");
fn key(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
fn task(i: u128) -> AttemptBindingV1 {
    AttemptBindingV1 {
        tenant_id: key(1),
        mission_id: key(2),
        attempt_id: key(i),
        generation: 1,
        mission_kind: "demo".into(),
        data_workspace_id: None,
    }
}
fn fixture(db: Option<Connection>, n: usize) -> Pool {
    if let Some(c) = &db {
        schema(c)
    }
    let mut inner = WarmPoolInner {
        pods: HashMap::new(),
        virgin_queue: VecDeque::new(),
        bound_attempts: HashMap::new(),
        tenant_quotas: HashMap::new(),
        tenant_usage: HashMap::new(),
        audit_events: Vec::new(),
        seen_pods_durable: HashSet::new(),
        db,
    };
    for id in 1..=n {
        let vid = format!("slot-{id}");
        inner.virgin_queue.push_back(vid.clone());
        inner.pods.insert(
            vid.clone(),
            TrackedPodRecord {
                state: WarmPodStateV1::Virgin {
                    created_at_ms: 30,
                    expires_at_ms: 5000 + (id as i64),
                },
                resources: PodResourceAllocationV1 {
                    cpu_millicores: 250,
                    memory_mib: 512,
                },
                ever_bound_tenant: None,
                quota_held: false,
                runtime_class: QualifiedRuntimeClassV1,
                pod_name: vid,
                namespace: "test".into(),
            },
        );
    }
    Pool {
        inner: Mutex::new(inner),
        config: Config {
            target_admission_latency_ms: 2,
            default_tenant_quota: Default::default(),
        },
    }
}
fn usage(pool: &Pool) -> TenantQuotaUsageV1 {
    pool.inner
        .lock()
        .unwrap()
        .tenant_usage
        .get(&key(1))
        .copied()
        .unwrap_or_default()
}
fn db_count(c: &Connection) -> u32 {
    c.query_row(
        "SELECT COUNT(*) FROM cloud_pod_bindings_v1 WHERE destroyed_confirmed=0",
        [],
        |row| row.get(0),
    )
    .unwrap()
}
fn memory() -> Connection {
    Connection::open_in_memory().unwrap()
}
fn first() -> String {
    "slot-1".into()
}
const DONE: TerminationReasonV1 = TerminationReasonV1::AttemptCompleted;
#[test]
fn r013_elapsed_time_is_persisted_after_the_specialization_callback_returns() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("times.db");
    let pool = fixture(Some(Connection::open(&path).unwrap()), 1);
    let receipt = pool
        .claim_virgin_pod_with_specializer(task(3), 100, 100, |initial| {
            assert_eq!(initial.admission_latency_ms, 0);
            std::thread::sleep(Duration::from_millis(12));
            Ok(())
        })
        .unwrap();
    assert!(receipt.admission_latency_ms >= 12 && !receipt.within_slo);
    let WarmPodStateV1::Bound {
        admission_latency_ms,
        ..
    } = pool.pod_state(&first()).unwrap().unwrap()
    else {
        panic!()
    };
    assert_eq!(receipt.admission_latency_ms, admission_latency_ms);
    drop(pool);
    let db = Connection::open(&path).unwrap();
    let latency: i64 = db
        .query_row(
            "SELECT admission_latency_ms FROM cloud_pod_bindings_v1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        u64::try_from(latency).unwrap(),
        receipt.admission_latency_ms
    );
    assert_eq!(db_count(&db), 1);
}
#[test]
fn r014_reject_times_before_creation_or_assignment_without_changing_counters() {
    let pool = fixture(Some(memory()), 2);
    assert!(pool.begin_pod_termination(&first(), DONE, 29).is_err());
    assert_eq!(pool.virgin_pool_len().unwrap(), 2);
    let r = pool
        .claim_virgin_pod_with_specializer(task(3), 100, 100, |_| Ok(()))
        .unwrap();
    for t in [-1, 0, 1, 99] {
        assert!(matches!(
            pool.begin_pod_termination(&r.pod_uid, DONE, t),
            Err(WarmPoolError::InvalidTimestamp)
        ));
        assert!(matches!(
            pool.pod_state(&r.pod_uid).unwrap(),
            Some(WarmPodStateV1::Bound { .. })
        ));
        assert_eq!(usage(&pool).active_workers, 1);
    }
    pool.begin_pod_termination(&r.pod_uid, DONE, 100).unwrap();
    assert!(matches!(
        pool.pod_state(&r.pod_uid).unwrap(),
        Some(WarmPodStateV1::Terminated {
            terminated_at_ms: 100,
            ..
        })
    ));
    assert_eq!(usage(&pool).active_workers, 1);
}
#[test]
fn destruction_confirmation_releases_the_exact_reserved_capacity_only_once() {
    for durable in [false, true] {
        let pool = fixture(durable.then(memory), 2);
        pool.claim_virgin_pod_with_specializer(task(3), 100, 101, |_| Ok(()))
            .unwrap();
        let before = usage(&pool);
        assert_eq!(
            (
                before.active_workers,
                before.allocated_cpu_millicores,
                before.allocated_memory_mib
            ),
            (1, 250, 512)
        );
        assert!(pool.confirm_pod_destroyed(&first(), 102).is_err());
        assert!(pool.confirm_pod_destroyed(&"slot-2".into(), 102).is_err());
        assert!(pool.confirm_pod_destroyed(&"missing".into(), 102).is_err());
        assert!(
            pool.begin_pod_termination(&"missing".into(), DONE, 102)
                .is_err()
        );
        pool.begin_pod_termination(&first(), DONE, 105).unwrap();
        pool.begin_pod_termination(&first(), DONE, 106).unwrap();
        assert_eq!(usage(&pool), before);
        assert!(pool.confirm_pod_destroyed(&first(), 0).is_err());
        pool.confirm_pod_destroyed(&first(), 107).unwrap();
        pool.confirm_pod_destroyed(&first(), 108).unwrap();
        assert_eq!(usage(&pool), TenantQuotaUsageV1::default());
        let g = pool.inner.lock().unwrap();
        assert_eq!(
            g.audit_events
                .iter()
                .filter(|e| e.kind == WarmPoolAuditKindV1::PodDestructionConfirmed)
                .count(),
            1
        );
        if let Some(db) = &g.db {
            assert_eq!(db_count(db), 0);
        }
    }
}
#[test]
fn idle_slot_expiry_preserves_queue_order_and_does_not_consume_quota() {
    let pool = fixture(None, 3);
    let mut g = pool.inner.lock().unwrap();
    assert!(recycle_expired_locked(&mut g, 5000).is_empty());
    assert_eq!(recycle_expired_locked(&mut g, 5001), [first()]);
    assert_eq!(recycle_expired_locked(&mut g, 5001), Vec::<String>::new());
    assert_eq!(g.virgin_queue.front().unwrap(), "slot-2");
    assert_eq!(recycle_expired_locked(&mut g, 6000), ["slot-2", "slot-3"]);
    assert_eq!(g.audit_events.len(), 3);
    drop(g);
    pool.confirm_pod_destroyed(&first(), 6001).unwrap();
    assert_eq!(usage(&pool).active_workers, 0);
}
#[test]
fn preexisting_and_fresh_capacity_limits_stop_at_one_worker_cpu_or_memory() {
    for (workers, cpu, mem) in [(1, 1000, 2048), (2, 499, 4096), (2, 1500, 1023)] {
        let mut pool = fixture(None, 2);
        pool.config.default_tenant_quota = TenantQuotaConfigV1 {
            max_active_workers: workers,
            max_cpu_millicores: cpu,
            max_memory_mib: mem,
        };
        pool.claim_virgin_pod_with_specializer(task(3), 1, 100, |_| Ok(()))
            .unwrap();
        assert!(matches!(
            pool.claim_virgin_pod_with_specializer(task(4), 100, 101, |_| panic!()),
            Err(WarmPoolError::TenantQuotaExceeded(_))
        ));
        assert_eq!(pool.virgin_pool_len().unwrap(), 1);
        pool.begin_pod_termination(&first(), DONE, 102).unwrap();
        pool.confirm_pod_destroyed(&first(), 102).unwrap();
        assert!(
            pool.claim_virgin_pod_with_specializer(task(4), 100, 103, |_| Ok(()))
                .is_ok()
        );
        assert_eq!(usage(&pool).active_workers, 1);
    }
}
#[test]
fn failed_specialization_keeps_one_reserved_slot_until_confirmed_removed() {
    let pool = fixture(Some(memory()), 2);
    let failure = pool.claim_virgin_pod_with_specializer(task(3), 100, 100, |_| Err("not ready"));
    assert!(matches!(
        failure,
        Err(WarmPoolError::SpecializationFailed { .. })
    ));
    assert!(matches!(
        pool.claim_virgin_pod_with_specializer(task(3), 101, 101, |_| panic!()),
        Err(WarmPoolError::AttemptAlreadyBound)
    ));
    assert_eq!(usage(&pool).active_workers, 1);
    assert_eq!(pool.virgin_pool_len().unwrap(), 1);
    assert_eq!(db_count(pool.inner.lock().unwrap().db.as_ref().unwrap()), 1);
    pool.confirm_pod_destroyed(&first(), 101).unwrap();
    assert_eq!(usage(&pool).active_workers, 0);
    assert_eq!(db_count(pool.inner.lock().unwrap().db.as_ref().unwrap()), 0);
}
#[test]
fn unconfirmed_removal_of_an_idle_slot_is_idempotent_even_without_a_database_record() {
    let pool = fixture(Some(memory()), 1);
    pool.begin_pod_termination(&first(), TerminationReasonV1::PoolDrained, 30)
        .unwrap();
    assert_eq!(pool.virgin_pool_len().unwrap(), 0);
    pool.confirm_pod_destroyed(&first(), 31).unwrap();
    assert_eq!(usage(&pool).active_workers, 0);
    assert_eq!(pool.inner.lock().unwrap().audit_events.len(), 2);
}
#[test]
fn invalid_clock_or_empty_queue_never_calls_the_runtime() {
    let pool = fixture(None, 0);
    for (start, end) in [(0, 1), (1, 0), (2, 1)] {
        assert!(matches!(
            pool.claim_virgin_pod_with_specializer(task(3), start, end, |_| panic!()),
            Err(WarmPoolError::InvalidTimestamp)
        ));
    }
    assert!(matches!(
        pool.claim_virgin_pod_with_specializer(task(3), 1, 1, |_| panic!()),
        Err(WarmPoolError::NoVirginPodAvailable)
    ));
}
#[test]
fn a_failure_before_specialization_has_no_effect_and_leaves_the_queue_intact() {
    let pool = fixture(Some(memory()), 1);
    pool.inner.lock().unwrap().db.as_ref().unwrap().execute_batch("CREATE TRIGGER stop_insert BEFORE INSERT ON cloud_pod_bindings_v1 BEGIN SELECT RAISE(ABORT,'write interrupted'); END;").unwrap();
    let r =
        pool.claim_virgin_pod_with_specializer(task(3), 100, 100, |_| panic!("no effect expected"));
    assert!(matches!(r, Err(WarmPoolError::DurableStoreFailure(_))));
    assert_eq!(usage(&pool).active_workers, 0);
    assert_eq!(pool.virgin_pool_len().unwrap(), 1);
    assert_eq!(db_count(pool.inner.lock().unwrap().db.as_ref().unwrap()), 0);
}
#[test]
fn f009_a_failed_latency_update_after_a_successful_callback_must_preserve_capacity_accounting() {
    let pool = fixture(Some(memory()), 1);
    pool.inner.lock().unwrap().db.as_ref().unwrap().execute_batch("CREATE TRIGGER stop_latency BEFORE UPDATE OF admission_latency_ms ON cloud_pod_bindings_v1 BEGIN SELECT RAISE(ABORT,'write interrupted'); END;").unwrap();
    let mut effects = 0;
    let receipt = pool.claim_virgin_pod_with_specializer(task(3), 100, 100, |_| {
        effects += 1;
        Ok(())
    });
    assert!(matches!(
        receipt,
        Err(WarmPoolError::DurableStoreFailure(_))
    ));
    assert_eq!(effects, 1);
    assert_eq!(pool.virgin_pool_len().unwrap(), 0);
    let saved = db_count(pool.inner.lock().unwrap().db.as_ref().unwrap());
    let in_memory = usage(&pool).active_workers;
    assert_eq!(saved, 1);
    let stale = matches!(
        pool.pod_state(&first()).unwrap(),
        Some(WarmPodStateV1::Virgin { .. })
    );
    assert_eq!(
        (in_memory, stale),
        (saved, false),
        "after successful callback and failed latency update, sqlite={saved}, in memory={in_memory}, slot still shown as virgin={stale}"
    );
}
#[test]
fn f010_no_release_can_be_confirmed_with_an_instant_preceding_the_termination_request() {
    let pool = fixture(Some(memory()), 1);
    pool.claim_virgin_pod_with_specializer(task(3), 100, 100, |_| Ok(()))
        .unwrap();
    pool.begin_pod_termination(&first(), DONE, 200).unwrap();
    let r = pool.confirm_pod_destroyed(&first(), 199);
    let saved = db_count(pool.inner.lock().unwrap().db.as_ref().unwrap());
    let usage = usage(&pool).active_workers;
    let timestamps = pool
        .inner
        .lock()
        .unwrap()
        .audit_events
        .iter()
        .map(|event| event.timestamp_ms)
        .collect::<Vec<_>>();
    assert!(
        r.is_err() && saved == 1 && usage == 1,
        "confirmation dated before request was accepted={}, remaining reservations database={saved}, memory={usage}, event times={timestamps:?}",
        r.is_ok()
    );
}

#[test]
fn a_failed_final_database_write_does_not_release_the_reservation_before_retry() {
    let pool = fixture(Some(memory()), 1);
    pool.claim_virgin_pod_with_specializer(task(3), 100, 100, |_| Ok(()))
        .unwrap();
    pool.begin_pod_termination(&first(), DONE, 120).unwrap();
    let control = |sql: &str| {
        pool.inner
            .lock()
            .unwrap()
            .db
            .as_ref()
            .unwrap()
            .execute_batch(sql)
            .unwrap()
    };
    control(
        "CREATE TEMP TRIGGER stop_end BEFORE UPDATE OF destroyed_confirmed ON cloud_pod_bindings_v1 BEGIN SELECT RAISE(ABORT,'write interrupted'); END;",
    );
    assert!(pool.confirm_pod_destroyed(&first(), 130).is_err());
    assert_eq!(usage(&pool).active_workers, 1);
    assert_eq!(db_count(pool.inner.lock().unwrap().db.as_ref().unwrap()), 1);
    control("DROP TRIGGER stop_end;");
    pool.confirm_pod_destroyed(&first(), 131).unwrap();
    assert_eq!(usage(&pool).active_workers, 0);
    assert_eq!(db_count(pool.inner.lock().unwrap().db.as_ref().unwrap()), 0);
}
'''

if __name__ == '__main__':
    sys.exit(main())
