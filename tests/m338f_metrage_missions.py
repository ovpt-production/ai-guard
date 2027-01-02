"""Offline branch tests against the checked-out AI-Guard Rust code: missions.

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
DEPS_NEEDED = ['serde', 'serde_json', 'tokio', 'rusqlite', 'anyhow', 'uuid', 'tempfile']
SPANS = {'src/aifm/store.rs': [(4931, 5119), (5967, 6013)],
 'src/aifm/service.rs': [(3874, 3907),
                         (3912, 3913),
                         (3925, 3929),
                         (3943, 3946),
                         (3984, 3988),
                         (4000, 4012),
                         (4021, 4121)],
 'src/aifm/model.rs': [(19, 19),
                       (344, 354),
                       (669, 671),
                       (700, 701),
                       (707, 708),
                       (712, 716),
                       (740, 752),
                       (791, 800)],
 'src/aifm/service/ephemeral.rs': [(1, 9)]}
ADAPTERS = {'src/aifm/store.rs': {4930: 'impl AifmStore {', 6014: '}'},
 'src/aifm/service.rs': {3873: 'impl Service {', 4020: 'let synthetic_reader=();', 4122: '}'},
 'src/aifm/model.rs': {668: "impl Times{ fn check(&self)->Result<(),&'static str>{",
                       672: 'Ok(())}}',
                       699: '#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]'}}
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-missions-") as dirname:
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
#![allow(unused_imports, unused_variables, dead_code, private_interfaces)]
use anyhow::{Result, ensure};
use rusqlite::TransactionBehavior;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Barrier, Mutex, OnceLock};
use std::time::Duration;
use uuid::Uuid;
include!("src/aifm/model.rs");
mod ephemeral {
    include!("src/aifm/service/ephemeral.rs");
}
include!("src/aifm/store.rs");
include!("src/aifm/service.rs");
fn key(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
#[derive(Debug)]
enum AifmStoreError {
    Unavailable(String),
    QuotaExceeded,
    Conflict(String),
}
impl From<rusqlite::Error> for AifmStoreError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unavailable("sample".into())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Request {
    mission: Mission,
    profile: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Mission {
    workflow: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct MissionOperationRow {
    operation_id: Uuid,
    mission_id: Uuid,
    request: Request,
    execution_mode: Option<String>,
    state: MissionOperationStateV1,
    generation: u64,
    policy_generation: u64,
    namespace: String,
    cluster_id: String,
    terminal: bool,
    cleanup_confirmed: bool,
    resources_absent: bool,
    quota_held: bool,
    terminal_reason: Option<String>,
    revocation_reason: Option<String>,
    created_at: i64,
    observed_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
    approval_checkpoint: Option<String>,
    resumed_from_operation_id: Option<Uuid>,
    previous_pod_uid: Option<String>,
    pod_name: Option<String>,
    pod_uid: Option<String>,
    job_name: String,
    job_uid: Option<String>,
    data_workspace_id: Option<Uuid>,
    data_workspace_slug: Option<String>,
    resume_operation_id: Option<Uuid>,
    cancel_requested: bool,
    remove_requested: bool,
}
fn op(id: u128) -> MissionOperationRow {
    MissionOperationRow {
        operation_id: key(id),
        mission_id: key(id + 1000),
        request: Request {
            mission: Mission {
                workflow: "compte".into(),
            },
            profile: "demo".into(),
        },
        execution_mode: None,
        state: MissionOperationStateV1::Accepted,
        generation: 2,
        policy_generation: 1,
        namespace: "test".into(),
        cluster_id: "lab".into(),
        terminal: false,
        cleanup_confirmed: false,
        resources_absent: false,
        quota_held: true,
        terminal_reason: None,
        revocation_reason: None,
        created_at: id as i64,
        observed_at: id as i64,
        expires_at: 10000,
        revoked_at: None,
        approval_checkpoint: None,
        resumed_from_operation_id: None,
        previous_pod_uid: None,
        pod_name: None,
        pod_uid: None,
        job_name: "row".into(),
        job_uid: None,
        data_workspace_id: Some(key(3)),
        data_workspace_slug: Some("atelier".into()),
        resume_operation_id: None,
        cancel_requested: false,
        remove_requested: false,
    }
}
fn ended(id: u128) -> MissionOperationRow {
    MissionOperationRow {
        terminal: true,
        resources_absent: true,
        cleanup_confirmed: true,
        quota_held: false,
        state: MissionOperationStateV1::Removed,
        ..op(id)
    }
}
fn load_operation_tx(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
) -> Result<Option<MissionOperationRow>, AifmStoreError> {
    let data: Option<String> = tx
        .query_row(
            "SELECT payload FROM mission_operations WHERE operation_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(data.map(|s| serde_json::from_str(&s).unwrap()))
}
struct AifmStore {
    db: Mutex<Connection>,
}
impl AifmStore {
    fn insert(&self, row: &MissionOperationRow) {
        self.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO mission_operations VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    row.operation_id.to_string(),
                    key(1).to_string(),
                    key(2).to_string(),
                    row.data_workspace_id.map(|x| x.to_string()),
                    row.created_at,
                    row.quota_held,
                    row.terminal,
                    row.cancel_requested,
                    row.remove_requested,
                    row.cleanup_confirmed,
                    serde_json::to_string(row).unwrap()
                ],
            )
            .unwrap();
    }
}
type AifmServiceError = AifmStoreError;
struct Times {
    approved_at: i64,
    expires_at: i64,
}
struct Service {
    installation_id: Uuid,
    store: AifmStore,
    visits: Mutex<Vec<Uuid>>,
}
impl Service {
    fn open(c: Connection) -> Self {
        c.execute_batch("CREATE TABLE IF NOT EXISTS mission_operations(operation_id TEXT PRIMARY KEY,installation_id TEXT,tenant_id TEXT,data_workspace_id TEXT,created_at INTEGER,quota_held INTEGER,terminal INTEGER,cancel_requested INTEGER,remove_requested INTEGER,cleanup_confirmed INTEGER,payload TEXT)").unwrap();
        Self {
            installation_id: key(1),
            store: AifmStore { db: Mutex::new(c) },
            visits: Default::default(),
        }
    }
    fn new() -> Self {
        Self::open(Connection::open_in_memory().unwrap())
    }
    async fn get_mission_operation(&self, _unused: &(), _inst: Uuid, id: Uuid) -> Result<()> {
        self.visits.lock().unwrap().push(id);
        Ok(())
    }
    fn page(&self, workspace: Option<Uuid>) -> EphemeralSandboxListResponseV1 {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(self.list_ephemeral_sandboxes_for_human_scoped(key(2), workspace))
            .unwrap()
    }
    fn visits(&self) -> HashSet<Uuid> {
        self.visits.lock().unwrap().iter().copied().collect()
    }
    fn add(&self, start: u128, count: u128, group: u128) {
        for i in start..start + count {
            let mut r = op(i);
            r.data_workspace_id = Some(key(group));
            self.store.insert(&r);
        }
    }
}
#[test]
fn r008_resume_expires_strictly_after_the_recorded_start() {
    for (start, end, valid) in [
        (0, 1, false),
        (-1, 1, false),
        (1, 0, false),
        (10, 9, false),
        (10, 10, false),
        (10, 11, true),
        (i64::MAX - 1, i64::MAX, true),
    ] {
        let sample = Times {
            approved_at: start,
            expires_at: end,
        };
        assert_eq!(sample.check().is_ok(), valid);
    }
}
#[test]
fn rd012_one_active_and_one_hundred_completed_rows_survive_database_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("operations.db");
    let s = Service::open(Connection::open(&p).unwrap());
    let mut running = op(1);
    running.pod_name = Some("pod-one".into());
    running.state = MissionOperationStateV1::PodObserved;
    s.store.insert(&running);
    for i in 2..=101 {
        s.store.insert(&ended(i));
    }
    drop(s);
    let s = Service::open(Connection::open(&p).unwrap());
    for filter in [None, Some(key(3))] {
        let a = s.page(filter);
        let count = s.store.active_quota_count(key(1), key(2)).unwrap();
        assert_eq!(count, 1);
        assert_eq!(a.active_count, count as usize);
        assert_eq!(
            (a.items.len(), a.destroyed_count, a.residual_pods_total),
            (100, 99, 1)
        );
        assert_eq!(a.items.last().unwrap().operation_id, key(1));
    }
}
#[test]
fn a_single_32_row_page_rotates_through_all_active_operations_in_two_refreshes() {
    let s = Service::new();
    s.add(1, 32, 3);
    for _ in 0..2 {
        assert_eq!(s.page(Some(key(3))).active_count, 32);
    }
    assert_eq!(s.visits().len(), 32);
    assert_eq!(s.visits.lock().unwrap().len(), 32);
}
#[test]
fn f007_alternating_equal_sized_dashboards_must_refresh_every_operation_in_both_lists() {
    let s = Service::new();
    s.add(1, 32, 3);
    s.add(101, 32, 4);
    for _ in 0..8 {
        for filter in [3, 4] {
            let view = s.page(Some(key(filter)));
            assert_eq!(view.items.len(), 32);
            assert_eq!(view.active_count, 32);
            assert_eq!(
                s.store
                    .active_quota_count_for_data_workspace(key(1), key(2), key(filter))
                    .unwrap(),
                32
            );
        }
    }
    let visits = s.visits();
    let a = (1..=32).filter(|n| visits.contains(&key(*n))).count();
    let b = (101..=132).filter(|n| visits.contains(&key(*n))).count();
    assert_eq!(s.visits.lock().unwrap().len(), 256);
    assert_eq!(
        (a, b),
        (32, 32),
        "two alternating filters, eight refreshes each, 256 attempts, distinct visits {} + {}",
        a,
        b
    );
}
#[test]
fn f008_the_101st_active_operation_must_eventually_receive_an_observation() {
    let s = Service::new();
    s.add(1, 101, 3);
    assert_eq!(s.store.active_quota_count(key(1), key(2)).unwrap(), 101);
    let direct = s
        .store
        .list_mission_operations_for_human_dashboard(key(1), key(2), None, 200)
        .unwrap();
    assert_eq!(direct.len(), 101);
    let mut last_count = 0;
    for _ in 0..20 {
        last_count = s.page(None).active_count;
    }
    let visits = s.visits();
    assert_eq!(
        visits.len(),
        101,
        "101 in SQLite, returned active_count={last_count}, after 20 refreshes number observed={}, oldest observed={}",
        visits.len(),
        visits.contains(&key(1))
    );
}
#[test]
fn cleanup_refreshes_do_not_consume_the_live_budget() {
    let s = Service::new();
    s.add(1, 17, 3);
    for i in [51, 52] {
        let mut row = op(i);
        row.cancel_requested = i == 51;
        row.remove_requested = i == 52;
        s.store.insert(&row);
    }
    let v = s.page(None);
    assert_eq!(
        (v.items.len(), v.active_count, v.residual_pods_total),
        (19, 19, 19)
    );
    assert_eq!(v.items[0].display_status, "DESTROYING");
    let t = s.visits();
    assert_eq!(t.len(), 18);
    assert!(t.contains(&key(51)) && t.contains(&key(52)));
}
#[test]
fn separate_counters_distinguish_suspended_resuming_running_and_terminal_rows() {
    let s = Service::new();
    assert!(s.page(None).items.is_empty());
    for i in 1..=6 {
        let mut row = op(i);
        match i {
            1 => {
                row.state = MissionOperationStateV1::SuspendedForApproval;
            }
            2 => {
                row.resumed_from_operation_id = Some(key(1));
            }
            3 => {
                row.execution_mode = Some("resume".into());
            }
            4 => {
                row.pod_name = Some("pod".into());
            }
            5 => {
                row = ended(5);
            }
            _ => {
                row.state = MissionOperationStateV1::Failed;
                row.terminal = true;
            }
        }
        s.store.insert(&row);
    }
    let v = s.page(None);
    assert_eq!(
        (
            v.active_count,
            v.awaiting_approval_count,
            v.destroyed_count,
            v.residual_pods_total
        ),
        (4, 1, 1, 5)
    );
    assert_eq!(
        v.items
            .iter()
            .map(|r| r.display_status.as_str())
            .collect::<Vec<_>>(),
        [
            "DESTROYING",
            "DESTROYED",
            "RUNNING",
            "RESUMING",
            "RESUMING",
            "AWAITING_APPROVAL"
        ]
    );
}
#[test]
fn equal_timestamps_keep_inclusion_and_the_returned_display_order_distinct() {
    let s = Service::new();
    for id in (1..=205).rev() {
        let mut row = ended(id);
        row.created_at = 5;
        s.store.insert(&row);
    }
    for (limit, size) in [(0, 1), (1, 1), (101, 101), (200, 200), (201, 200)] {
        let rows = s
            .store
            .list_mission_operations_for_human_dashboard(key(1), key(2), Some(key(3)), limit)
            .unwrap();
        assert_eq!(rows.len(), size);
        assert!(
            rows.windows(2)
                .all(|p| p[0].operation_id > p[1].operation_id)
        );
    }
    assert_eq!(s.page(None).destroyed_count, 100);
    assert!(s.visits().is_empty());
}

#[test]
fn rd013_repeated_refreshes_must_eventually_check_the_seventeenth_active_operation() {
    let s = Service::new();
    for id in 1..=17 {
        s.store.insert(&op(id));
    }
    for _ in 0..3 {
        let view = s.page(None);
        assert_eq!(view.items.len(), 17);
        assert_eq!(view.active_count, 17);
    }
    let visits = s.visits.lock().unwrap();
    let unique = visits.iter().copied().collect::<HashSet<_>>();
    assert_eq!(
        unique.len(),
        17,
        "{} observations over three refreshes, oldest reviewed={}",
        visits.len(),
        unique.contains(&key(1))
    );
}

#[test]
fn one_hundred_active_entries_all_receive_an_observation_over_seven_refreshes() {
    let s = Service::new();
    s.add(1, 100, 3);
    for _ in 0..7 {
        let page = s.page(None);
        assert_eq!((page.items.len(), page.active_count), (100, 100));
    }
    assert_eq!(s.visits().len(), 100);
}
#[test]
fn different_odd_list_lengths_do_not_lose_the_last_entry_in_the_rotation() {
    let s = Service::new();
    s.add(1, 17, 3);
    s.add(101, 31, 4);
    for _ in 0..31 {
        for id in [3, 4] {
            s.page(Some(key(id)));
        }
    }
    assert_eq!(s.visits().len(), 48);
}
'''

if __name__ == '__main__':
    sys.exit(main())
