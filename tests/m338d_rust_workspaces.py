"""Offline branch tests against the checked-out AI-Guard Rust code: workspaces.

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
import tomllib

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
DEPS_NEEDED = ['anyhow', 'axum', 'rusqlite', 'serde', 'serde_json', 'tempfile', 'tokio', 'uuid']
SPANS = {'src/aifm/model.rs': [(19, 19), (21, 21), (344, 398), (686, 763), (790, 800), (810, 897)],
 'src/aifm/persistent_workspaces.rs': [(46, 49),
                                       (63, 63),
                                       (68, 68),
                                       (83, 121),
                                       (159, 249),
                                       (514, 519),
                                       (592, 604),
                                       (1151, 1161)],
 'src/aifm/store.rs': [(4844, 5119),
                       (5967, 6047),
                       (6129, 6147),
                       (6175, 6179),
                       (7337, 7360),
                       (7409, 7420)],
 'src/aifm/service.rs': [(951, 972),
                         (980, 986),
                         (1050, 1090),
                         (1700, 1731),
                         (1740, 1755),
                         (1772, 1812),
                         (1931, 1939),
                         (1950, 1959),
                         (2461, 2479),
                         (2817, 2833),
                         (3089, 3090),
                         (3125, 3190),
                         (3633, 3683),
                         (3874, 3946),
                         (3984, 3988),
                         (4000, 4012),
                         (4021, 4121),
                         (8997, 9008)],
 'src/aifm/service/ephemeral.rs': [(1, 9)]}
ADAPTERS = {'src/aifm/persistent_workspaces.rs': {520: '}'},
 'src/aifm/store.rs': {4843: 'impl AifmStore {',
                       6128: 'fn check_new(&self, '
                             'record:&PersistentWorkspaceRecordV1,max_for_data_workspace:Option<u32>,max_total_storage_gib:u32)->Result<(),AifmStoreError>{let '
                             'mut c=self.db.lock().unwrap();let tx=c.transaction()?;let '
                             'dws_id=record.data_workspace_id.unwrap();',
                       6148: 'return Err(AifmStoreError::QuotaExceeded); }}',
                       6180: 'return Err(AifmStoreError::QuotaExceeded); } Ok(())}',
                       7408: 'fn '
                             'check_start(&self,record:&PersistentWorkspaceRecordV1,now_unix:i64,max_total_storage_gib:u32)->Result<(),AifmStoreError>{let '
                             'mut c=self.db.lock().unwrap();let tx=c.transaction()?;let '
                             'workspace_id=record.workspace_id;let '
                             'installation_id=record.installation_id;',
                       7421: 'return Err(AifmStoreError::QuotaExceeded);} Ok(())}}'},
 'src/aifm/service.rs': {1699: 'impl Service {',
                         3088: 'fn '
                               'readiness(&self,record:&PersistentWorkspaceRecordV1)->Result<PersistentWorkspaceReadinessV1,AifmServiceError>{',
                         4020: 'let synthetic_reader=();',
                         4122: '}'}}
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
    print("LLVM business conditions (isolated):",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338d-rust-workspaces-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work)}
        env["LLVM_PROFILE_FILE"]=str(work/"%m-%p.profraw")
        env.update(M338_SOURCE_ROOT=str(ROOT), CARGO_PKG_VERSION=tomllib.loads((ROOT/"Cargo.toml").read_text())["package"]["version"])
        for key in ("OVPT_RELEASE_TAG","AI_GUARD_VERSION","OVPT_BUILD_VERSION","AI_GUARD_BUILD_ID","OVPT_GIT_SHA","AI_GUARD_BUILD_REVISION"):
            env.pop(key, None)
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
use axum::http::StatusCode;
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
mod aifm {
    pub mod persistent_workspaces {
        use super::super::*;
        include!("src/aifm/persistent_workspaces.rs");
    }
}
use aifm::persistent_workspaces::*;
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
impl From<AifmStoreError> for AifmServiceError {
    fn from(_: AifmStoreError) -> Self {
        Self::new(AifmErrorCodeV1::ServiceUnavailable)
    }
}
#[derive(Debug)]
enum UiProxyAccessError {
    Unavailable(&'static str),
}
struct VerifiedUiProxySessionV1 {
    workspace_id: Uuid,
    installation_id: Uuid,
    tenant_id: Uuid,
    generation: u64,
}
#[derive(Debug, Clone)]
struct PersistentWorkspaceRecordV1 {
    workspace_id: Uuid,
    installation_id: Uuid,
    tenant_id: Uuid,
    generation: u64,
    state: PersistentWorkspaceStateV1,
    kill_reason: Option<String>,
    expires_at: i64,
    last_active_at: i64,
    idle_sleep_secs: u64,
    internal_ui_endpoint: Option<String>,
    data_workspace_id: Option<Uuid>,
    resources: PersistentWorkspaceResourcesV1,
}
fn record(id: u128, state: PersistentWorkspaceStateV1) -> PersistentWorkspaceRecordV1 {
    PersistentWorkspaceRecordV1 {
        workspace_id: key(id),
        installation_id: key(1),
        tenant_id: key(2),
        generation: 1,
        state,
        kill_reason: None,
        expires_at: 1000,
        last_active_at: 100,
        idle_sleep_secs: 120,
        internal_ui_endpoint: None,
        data_workspace_id: Some(key(3)),
        resources: PersistentWorkspaceResourcesV1 {
            storage_mib: Some(512),
            ..Default::default()
        },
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
    approval_checkpoint: Option<MissionApprovalCheckpointV1>,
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
    fn create(&self, row: &PersistentWorkspaceRecordV1) {
        self.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO persistent_workspaces VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![
                    row.workspace_id.to_string(),
                    row.installation_id.to_string(),
                    row.tenant_id.to_string(),
                    row.data_workspace_id.map(|x| x.to_string()),
                    row.generation as i64,
                    row.state.as_str(),
                    row.last_active_at,
                    row.idle_sleep_secs as i64,
                    row.expires_at,
                    serde_json::to_string(&row.resources).unwrap()
                ],
            )
            .unwrap();
    }
    fn list_persistent_workspaces(
        &self,
        installation_id: Uuid,
        tenant_id: Uuid,
        _a: Option<()>,
        _b: Option<()>,
    ) -> Result<Vec<PersistentWorkspaceRecordV1>> {
        let db = self.db.lock().unwrap();
        let mut q=db.prepare("SELECT workspace_id,state,last_active_at,idle_sleep_secs,expires_at FROM persistent_workspaces WHERE installation_id=?1 AND tenant_id=?2 ORDER BY workspace_id")?;
        Ok(q.query_map(
            params![installation_id.to_string(), tenant_id.to_string()],
            |r| {
                let id = Uuid::parse_str(&r.get::<_, String>(0)?).unwrap();
                let state = PersistentWorkspaceStateV1::parse(&r.get::<_, String>(1)?).unwrap();
                Ok(PersistentWorkspaceRecordV1 {
                    last_active_at: r.get(2)?,
                    idle_sleep_secs: r.get::<_, i64>(3)? as u64,
                    expires_at: r.get(4)?,
                    ..record(id.as_u128(), state)
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?)
    }
    fn existing(&self) -> Vec<PersistentWorkspaceRecordV1> {
        self.list_persistent_workspaces(key(1), key(2), None, None)
            .unwrap()
    }
}
struct Clock(AtomicI64);
impl Clock {
    fn now_unix(&self) -> i64 {
        self.now_unix_millis() / 1000
    }
    fn now_unix_millis(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    fn set(&self, millis: i64) {
        self.0.store(millis, Ordering::SeqCst);
    }
}
struct KillSwitchCoordinator;
struct Service {
    installation_id: Uuid,
    store: AifmStore,
    allowed_images: HashMap<String, String>,
    clock: Clock,
    workspace_transitions: Mutex<HashMap<Uuid, bool>>,
    max_active_missions: u32,
    max_total_workspace_storage_gib: OnceLock<u32>,
    checkpoint_budget: OnceLock<u64>,
    checkpoint_reserved: Mutex<u64>,
    data_workspace_policy: OnceLock<DataWorkspacePolicyConfigV1>,
    ui_proxy_origin: OnceLock<String>,
    gvisor_runtime_class_name: Option<String>,
    visits: Mutex<Vec<Uuid>>,
    effects: Mutex<Vec<(Uuid, String)>>,
    failures: HashSet<Uuid>,
}
impl Service {
    fn init(c: Connection) -> Self {
        c.execute_batch("CREATE TABLE IF NOT EXISTS mission_operations(operation_id TEXT PRIMARY KEY,installation_id TEXT,tenant_id TEXT,data_workspace_id TEXT,created_at INTEGER,quota_held INTEGER,terminal INTEGER,cancel_requested INTEGER,remove_requested INTEGER,cleanup_confirmed INTEGER,payload TEXT);
 CREATE TABLE IF NOT EXISTS persistent_workspaces(workspace_id TEXT PRIMARY KEY,installation_id TEXT,tenant_id TEXT,data_workspace_id TEXT,generation INTEGER,state TEXT,last_active_at INTEGER,idle_sleep_secs INTEGER,expires_at INTEGER,resources_json TEXT)").unwrap();
        Self {
            installation_id: key(1),
            store: AifmStore { db: Mutex::new(c) },
            allowed_images: Default::default(),
            clock: Clock(AtomicI64::new(220_000)),
            workspace_transitions: Default::default(),
            max_active_missions: 100,
            max_total_workspace_storage_gib: OnceLock::new(),
            checkpoint_budget: OnceLock::new(),
            checkpoint_reserved: Default::default(),
            data_workspace_policy: OnceLock::new(),
            ui_proxy_origin: OnceLock::new(),
            gvisor_runtime_class_name: None,
            visits: Default::default(),
            effects: Default::default(),
            failures: Default::default(),
        }
    }
    fn new() -> Self {
        Self::init(Connection::open_in_memory().unwrap())
    }
    fn served_tenants(&self) -> Vec<Uuid> {
        vec![key(2)]
    }
    fn effect(&self, id: Uuid, name: &str) -> Result<()> {
        if self.failures.contains(&id) {
            anyhow::bail!("local fixture operation unsuccessful");
        }
        self.effects.lock().unwrap().push((id, name.to_owned()));
        Ok(())
    }
    fn kill_persistent_workspace_internal(
        &self,
        _tenant: Uuid,
        id: Uuid,
        _who: &str,
        reason: &str,
        _remove: bool,
        _disabled: &KillSwitchCoordinator,
    ) -> Result<()> {
        self.effect(id, reason)
    }
    fn pause_persistent_workspace_internal(
        &self,
        _tenant: Uuid,
        id: Uuid,
        _who: &str,
        reason: &str,
    ) -> Result<()> {
        self.effect(id, reason)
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
}
fn client(out: &EphemeralSandboxListResponseV1) -> Value {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let js = r#"import {parseEphemeralSandboxList} from './front/src/ephemeral-sandboxes-model.ts';import {readFileSync} from "node:fs";const list=parseEphemeralSandboxList(JSON.parse(readFileSync(0,'utf8')));process.stdout.write(JSON.stringify([list.active_count,list.awaiting_approval_count,list.destroyed_count,list.residual_pods_total,list.items.map(i=>i.operation_id)]));"#;
    let mut child = Command::new("node")
        .current_dir(env!("M338_SOURCE_ROOT"))
        .args([
            "--disable-warning=ExperimentalWarning",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            js,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(out).unwrap())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    serde_json::from_slice(&result.stdout).unwrap()
}
#[test]
fn reservations_reject_overlapping_actions_and_release_exactly_one_generation() {
    let s = Service::new();
    let map = &s.workspace_transitions;
    let id = key(8);
    let first = WorkspaceTransition::reserve(map, id).unwrap();
    assert!(!first.volume_removal_requested());
    let b = Barrier::new(2);
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            b.wait();
            let err = WorkspaceTransition::reserve(map, id).err().unwrap();
            assert_eq!(err.status_code(), StatusCode::CONFLICT);
            assert!(!err.envelope().retryable);
            WorkspaceTransition::request_volume_removal(map, id);
        });
        let other = WorkspaceTransition::reserve(map, key(9)).unwrap();
        b.wait();
        worker.join().unwrap();
        assert!(first.volume_removal_requested());
        assert!(!other.volume_removal_requested());
    });
    drop(first);
    assert!(map.lock().unwrap().is_empty());
    WorkspaceTransition::request_volume_removal(map, id);
    let retry = WorkspaceTransition::reserve(map, id).unwrap();
    assert!(!retry.volume_removal_requested());
}
#[test]
fn readiness_distinguishes_cold_wake_mounting_running_expired_and_unavailable() {
    use PersistentWorkspaceStateV1::*;
    let s = Service::new();
    for (state, generation, endpoint, expiry, active, want, ready, stage, expired) in [
        (
            Provisioning,
            0,
            false,
            221,
            false,
            Provisioning,
            false,
            "pod_starting",
            false,
        ),
        (
            Provisioning,
            2,
            false,
            221,
            false,
            Provisioning,
            false,
            "workspace_mounting",
            false,
        ),
        (
            Paused,
            0,
            false,
            221,
            true,
            Provisioning,
            false,
            "pod_starting",
            false,
        ),
        (
            Stopped,
            1,
            false,
            221,
            true,
            Provisioning,
            false,
            "workspace_mounting",
            false,
        ),
        (
            Running,
            1,
            false,
            221,
            false,
            Running,
            false,
            "ui_booting",
            false,
        ),
        (Running, 2, true, 221, true, Running, true, "ready", false),
        (
            Running,
            2,
            true,
            220,
            false,
            Stopped,
            false,
            "pod_starting",
            true,
        ),
        (
            Paused,
            1,
            false,
            221,
            false,
            Paused,
            false,
            "pod_starting",
            false,
        ),
        (
            Error,
            1,
            false,
            219,
            false,
            Error,
            false,
            "pod_starting",
            true,
        ),
    ] {
        let r = PersistentWorkspaceRecordV1 {
            generation,
            internal_ui_endpoint: endpoint.then(|| "sample".to_owned()),
            expires_at: expiry,
            ..record(8, state)
        };
        let hold = active.then(|| {
            WorkspaceTransition::reserve(&s.workspace_transitions, r.workspace_id).unwrap()
        });
        let got = s.readiness(&r).unwrap();
        assert_eq!(
            got,
            PersistentWorkspaceReadinessV1 {
                state: want,
                ready,
                stage: stage.into(),
                expired,
                transition_active: active
            }
        );
        assert_eq!(
            serde_json::from_value::<PersistentWorkspaceReadinessV1>(
                serde_json::to_value(&got).unwrap()
            )
            .unwrap(),
            got
        );
        drop(hold);
    }
}
#[test]
fn global_and_per_workspace_limits_are_applied_independently() {
    let s = Service::new();
    assert_eq!(s.max_total_workspace_storage_gib(), 100);
    assert!(s.attach_max_total_workspace_storage_gib(0).is_err());
    assert!(s.attach_max_total_workspace_storage_gib(10_001).is_err());
    s.attach_max_total_workspace_storage_gib(1).unwrap();
    assert_eq!(s.max_total_workspace_storage_gib(), 1);
    assert!(s.attach_max_total_workspace_storage_gib(2).is_err());
    assert_eq!(s.max_active_missions_for_data_workspace(Some(key(1))), None);
    for (a, b) in [
        (Some(0), None),
        (Some(101), None),
        (None, Some(0)),
        (None, Some(1001)),
    ] {
        let mut options = DataWorkspacePolicyConfigV1 {
            max_active_missions_per_data_workspace: a,
            max_persistent_workspaces_per_data_workspace: b,
            ..Default::default()
        };
        assert!(s.attach_data_workspace_policy(options.clone()).is_err());
        options = DataWorkspacePolicyConfigV1::default();
        options.data_workspace_quotas.insert(
            key(1),
            DataWorkspaceQuotaV1 {
                max_active_missions: a,
                max_persistent_workspaces: b,
            },
        );
        assert!(s.attach_data_workspace_policy(options).is_err());
    }
    let mut set = DataWorkspacePolicyConfigV1 {
        max_active_missions_per_data_workspace: Some(8),
        max_persistent_workspaces_per_data_workspace: Some(5),
        ..Default::default()
    };
    set.data_workspace_quotas.insert(
        key(1),
        DataWorkspaceQuotaV1 {
            max_active_missions: Some(100),
            max_persistent_workspaces: None,
        },
    );
    set.data_workspace_quotas.insert(
        key(2),
        DataWorkspaceQuotaV1 {
            max_active_missions: None,
            max_persistent_workspaces: Some(1000),
        },
    );
    s.attach_data_workspace_policy(set.clone()).unwrap();
    assert!(s.attach_data_workspace_policy(set).is_err());
    for (index, a, b) in [
        (None, None, None),
        (Some(1), Some(100), Some(5)),
        (Some(2), Some(8), Some(1000)),
        (Some(3), Some(8), Some(5)),
    ] {
        assert_eq!(s.max_active_missions_for_data_workspace(index.map(key)), a);
        assert_eq!(
            s.max_persistent_workspaces_for_data_workspace(index.map(key)),
            b
        );
    }
}
#[test]
fn checkpoint_limit_includes_archives_and_parallel_reservations_then_releases_on_drop() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("archive"), b"abc").unwrap();
    let s = Service::new();
    let max = MAX_WORKSPACE_SNAPSHOT_BYTES;
    assert!(s.attach_checkpoint_budget(max - 1).is_err());
    s.attach_checkpoint_budget(2 * max + 3).unwrap();
    assert!(s.attach_checkpoint_budget(max).is_err());
    let one = s.reserve_checkpoint_bytes(dir.path()).unwrap();
    let two = s.reserve_checkpoint_bytes(dir.path()).unwrap();
    let err = s.reserve_checkpoint_bytes(dir.path()).err().unwrap();
    assert_eq!(err.status_code(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(err.envelope().retryable);
    assert_eq!(*s.checkpoint_reserved.lock().unwrap(), 2 * max);
    drop(two);
    assert_eq!(*s.checkpoint_reserved.lock().unwrap(), max);
    std::fs::write(dir.path().join("next"), [1_u8]).unwrap();
    assert!(s.reserve_checkpoint_bytes(dir.path()).is_err());
    drop(one);
    assert_eq!(*s.checkpoint_reserved.lock().unwrap(), 0);
    assert!(s.reserve_checkpoint_bytes(dir.path()).is_ok());
    assert!(
        s.reserve_checkpoint_bytes(&dir.path().join("missing"))
            .is_err()
    );
}
#[test]
fn storage_sum_matches_exact_mib_restarts_and_ignores_only_ended_workspaces() {
    use PersistentWorkspaceStateV1::*;
    let db = NamedDatabase::open();
    let s = db.service();
    let a = record(10, Paused);
    let b = record(11, Running);
    let mut z = record(12, Killed);
    z.resources.storage_mib = None;
    s.store.create(&a);
    s.store.create(&b);
    s.store.create(&z);
    let mut req = record(13, Provisioning);
    assert!(s.store.check_new(&req, Some(3), 1).is_err());
    assert!(s.store.check_new(&req, Some(2), 2).is_err());
    assert!(s.store.check_new(&req, Some(3), 2).is_ok());
    assert!(s.store.check_start(&a, 220, 1).is_ok());
    assert!(s.store.check_start(&b, 220, 1).is_err());
    assert!(s.store.check_start(&a, 1000, 1).is_err());
    let mut larger = a.clone();
    larger.resources.storage_mib = Some(513);
    assert!(s.store.check_start(&larger, 220, 1).is_err());
    larger.resources.storage_mib = Some(512);
    larger.kill_reason = Some("stopping".into());
    assert!(s.store.check_start(&larger, 220, 1).is_err());
    req.resources.storage_mib = None;
    req.resources.storage_gib = 1;
    assert!(s.store.check_new(&req, None, 2).is_ok());
    s.store.create(&req);
    drop(s);
    let reopened = db.service();
    let mut conn = reopened.store.db.lock().unwrap();
    let tx = conn.transaction().unwrap();
    assert_eq!(
        AifmStore::allocated_workspace_storage_mib_tx(&tx, key(1), None).unwrap(),
        2048
    );
    assert_eq!(
        AifmStore::allocated_workspace_storage_mib_tx(
            &tx,
            key(1),
            Some(&a.workspace_id.to_string())
        )
        .unwrap(),
        1536
    );
}
struct NamedDatabase(tempfile::TempDir);
impl NamedDatabase {
    fn open() -> Self {
        Self(tempfile::tempdir().unwrap())
    }
    fn service(&self) -> Service {
        Service::init(Connection::open(self.0.path().join("state.sqlite")).unwrap())
    }
}
fn touch(s: &Service, r: &PersistentWorkspaceRecordV1, t: i64) {
    s.store
        .touch_persistent_workspace_activity(
            &VerifiedUiProxySessionV1 {
                workspace_id: r.workspace_id,
                installation_id: r.installation_id,
                tenant_id: r.tenant_id,
                generation: r.generation,
            },
            t,
        )
        .unwrap();
}
#[test]
fn rd011_idling_cannot_pause_a_workspace_only_61_seconds_after_a_live_event_with_a_120_second_threshold()
 {
    use PersistentWorkspaceStateV1::*;
    let db = NamedDatabase::open();
    let s = db.service();
    let row = record(8, Running);
    s.store.create(&row);
    touch(&s, &row, 159);
    drop(s);
    let s = db.service();
    let remaining = s.store.existing()[0].last_active_at;
    assert_eq!(s.now_unix(), 220);
    let result = s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator);
    assert_eq!(
        result,
        (0, 0),
        "last observed action=159, stored={remaining}, now=220, threshold=120, actions={:?}",
        s.effects.lock().unwrap()
    );
}
#[test]
fn periodic_touch_delay_and_idling_order_have_exact_edges() {
    use PersistentWorkspaceStateV1::*;
    let s = Service::new();
    let r = record(10, Running);
    s.store.create(&r);
    touch(&s, &r, 160);
    assert_eq!(s.store.existing()[0].last_active_at, 160);
    assert_eq!(
        s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator),
        (0, 0)
    );
    s.clock.set(279_999);
    assert_eq!(
        s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator),
        (0, 0)
    );
    s.clock.set(280_000);
    assert_eq!(
        s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator),
        (0, 1)
    );
    assert_eq!(
        *s.effects.lock().unwrap(),
        vec![(key(10), "idle_sleep".into())]
    );
}
#[test]
fn repeated_idle_scan_prioritizes_expiry_and_only_counts_successful_commands() {
    use PersistentWorkspaceStateV1::*;
    let mut s = Service::new();
    s.failures.extend([key(7), key(8)]);
    for (id, state, expiry, idle) in [
        (1, Killed, 1, 1),
        (2, Running, 220, 60),
        (3, Running, 221, 120),
        (4, Running, 220, 0),
        (5, Running, 221, 0),
        (6, Paused, 300, 120),
        (7, Running, 220, 60),
        (8, Running, 300, 100),
        (9, Running, 1000, 121),
    ] {
        s.store.create(&PersistentWorkspaceRecordV1 {
            expires_at: expiry,
            idle_sleep_secs: idle,
            ..record(id, state)
        });
    }
    assert_eq!(
        s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator),
        (2, 1)
    );
    assert_eq!(
        *s.effects.lock().unwrap(),
        vec![
            (key(2), "ttl_expired".into()),
            (key(3), "idle_sleep".into()),
            (key(4), "ttl_expired".into())
        ]
    );
    s.store
        .db
        .lock()
        .unwrap()
        .execute_batch("DROP TABLE persistent_workspaces")
        .unwrap();
    assert_eq!(
        s.reap_expired_and_idle_persistent_workspaces(&KillSwitchCoordinator),
        (0, 0)
    );
}
#[test]
fn rd012_one_hundred_recent_ended_operations_must_not_erase_the_only_active_one() {
    let db = NamedDatabase::open();
    let s = db.service();
    let mut active = op(1);
    active.pod_name = Some("pod-one".into());
    active.state = MissionOperationStateV1::PodObserved;
    s.store.insert(&active);
    for i in 2..=100 {
        s.store.insert(&ended(i));
    }
    let first = s.page(None);
    let first_ui = client(&first);
    assert_eq!(first_ui[0], 1);
    assert_eq!(first_ui[2], 99);
    assert_eq!(first_ui[3], 1);
    assert_eq!(first.items.last().unwrap().operation_id, key(1));
    s.store.insert(&ended(101));
    drop(s);
    let s = db.service();
    let db_count = s.store.active_quota_count(key(1), key(2)).unwrap();
    assert_eq!(db_count, 1);
    let next = s.page(None);
    let page = client(&next);
    assert_eq!(
        page[0],
        db_count,
        "quota still in use, parser returned {} active, {} destroyed and {} residual in {} items",
        page[0],
        page[2],
        page[3],
        next.items.len()
    );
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
fn same_timestamp_rows_have_stable_order_and_workspace_counts_survive_reopening() {
    let db = NamedDatabase::open();
    let s = db.service();
    for i in 1..=204 {
        let mut entry = if i % 3 == 0 { ended(i) } else { op(i) };
        entry.created_at = 5;
        entry.data_workspace_id = Some(key(if i % 2 == 1 { 3 } else { 4 }));
        s.store.insert(&entry);
    }
    drop(s);
    let s = db.service();
    for (filter, limit, first, len) in [
        (None, 0, 204, 1),
        (None, 200, 204, 200),
        (None, 201, 204, 200),
        (Some(key(3)), 500, 203, 102),
        (Some(key(4)), 50, 204, 50),
    ] {
        let rows = s
            .store
            .list_mission_operations_for_tenant(key(1), key(2), filter, limit)
            .unwrap();
        assert_eq!(rows.len(), len);
        assert_eq!(rows[0].operation_id, key(first));
        assert!(
            rows.windows(2)
                .all(|p| p[0].operation_id > p[1].operation_id)
        );
    }
    assert_eq!(s.store.active_quota_count(key(1), key(2)).unwrap(), 136);
    for n in [3, 4] {
        assert_eq!(
            s.store
                .active_quota_count_for_data_workspace(key(1), key(2), key(n))
                .unwrap(),
            68
        );
    }
    let view = s.page(Some(key(3)));
    assert_eq!(view.items.len(), 100);
    assert!(
        view.items
            .iter()
            .all(|i| i.data_workspace_id == Some(key(3)))
    );
    assert_eq!(view.active_count + view.destroyed_count, 100);
}
#[test]
fn dashboard_status_precedence_and_resource_counts_match_the_client_parser() {
    use MissionOperationStateV1::*;
    let s = Service::new();
    let mut rows = vec![
        op(1),
        MissionOperationRow {
            state: PodObserved,
            ..op(2)
        },
        MissionOperationRow {
            pod_name: Some("run".into()),
            ..op(3)
        },
        MissionOperationRow {
            state: SuspendedForApproval,
            ..op(4)
        },
        MissionOperationRow {
            resumed_from_operation_id: Some(key(4)),
            ..op(5)
        },
        MissionOperationRow {
            execution_mode: Some("resume".into()),
            ..op(6)
        },
        MissionOperationRow {
            cancel_requested: true,
            ..op(7)
        },
        MissionOperationRow {
            remove_requested: true,
            ..op(8)
        },
        MissionOperationRow {
            resume_operation_id: Some(key(5)),
            state: SuspendedForApproval,
            ..op(9)
        },
        MissionOperationRow {
            state: Failed,
            ..op(10)
        },
        MissionOperationRow {
            state: Cancelled,
            ..op(11)
        },
        MissionOperationRow {
            state: Refused,
            ..op(12)
        },
        ended(13),
        MissionOperationRow {
            state: SuspendedForApproval,
            cancel_requested: true,
            ..op(14)
        },
        MissionOperationRow {
            state: SuspendedForApproval,
            remove_requested: true,
            ..op(15)
        },
        MissionOperationRow {
            cleanup_confirmed: true,
            ..op(16)
        },
        MissionOperationRow {
            resources_absent: true,
            ..op(17)
        },
    ];
    let expected = [
        "PROVISIONING",
        "RUNNING",
        "RUNNING",
        "AWAITING_APPROVAL",
        "RESUMING",
        "RESUMING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYED",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
        "DESTROYING",
    ];
    for (r, expected) in rows.iter_mut().zip(expected) {
        let view = s.ephemeral_sandbox_view_from_row(r);
        assert_eq!(view.display_status, expected);
        assert_eq!(view.raw_state, r.state);
        assert_eq!(view.operation_id, r.operation_id);
        assert_eq!(view.residual_pods, u32::from(!r.resources_absent));
        s.store.insert(r);
    }
    let dashboard = s.page(None);
    assert_eq!(
        client(&dashboard),
        json!([15, 1, 1, 15, (1..=17).rev().map(key).collect::<Vec<_>>()])
    );
    let timeline = s.visits.lock().unwrap();
    assert!(timeline.contains(&key(7)));
    assert!(timeline.contains(&key(8)));
    assert!(!timeline.contains(&key(13)));
}
#[test]
fn limit_on_active_refresh_excludes_pending_cleanup_from_its_budget() {
    let s = Service::new();
    for i in 1..=23 {
        let mut row = op(i);
        if i <= 3 {
            row.cancel_requested = true;
            row.terminal = true;
        }
        s.store.insert(&row);
    }
    s.page(None);
    let visited = s.visits.lock().unwrap();
    assert_eq!(visited.len(), 19);
    for i in 1..=3 {
        assert!(visited.contains(&key(i)));
    }
}
#[test]
fn tenant_with_no_recent_runs_does_not_trigger_extra_refreshes() {
    let s = Service::new();
    let out = s.page(None);
    assert_eq!(client(&out), json!([0, 0, 0, 0, []]));
    assert!(s.visits.lock().unwrap().is_empty());
    s.store.insert(&ended(9));
    let out = s.page(None);
    assert_eq!(client(&out), json!([0, 0, 1, 0, [key(9)]]));
    assert!(s.visits.lock().unwrap().is_empty());
}
#[test]
fn editions_keep_the_workspace_template_and_remaining_time_on_millisecond_edges() {
    let s = Service::new();
    assert_eq!(s.ui_proxy_origin_for(key(1)), None);
    for suffix in [
        "cloud.demo.ovpt.ai",
        "airgap.demo.ovpt.ai",
        "qa.k8s.home.arpa",
        "dev.k8s.home.arpa",
        "standalone.example",
    ] {
        for template in [true, false] {
            let current = Service::new();
            let host = format!("ws-ai-guard.{suffix}");
            let origin = if template {
                format!("https://{{workspace}}.{host}")
            } else {
                format!("https://{host}")
            };
            current.ui_proxy_origin.set(origin.clone()).unwrap();
            assert_eq!(current.ui_proxy_origin(), Some(origin.as_str()));
            for id in [key(1), key(2)] {
                let expected = if template {
                    format!("https://w-{}.{host}", id.simple())
                } else {
                    origin.clone()
                };
                assert_eq!(current.ui_proxy_origin_for(id), Some(expected));
            }
        }
    }
    for (now, ms) in [(219_999, 1), (220_000, 0), (220_001, 0)] {
        s.clock.set(now);
        assert_eq!(s.ui_session_remaining(220), Duration::from_millis(ms));
    }
}
#[test]
fn deterministic_image_choice_prefers_unleash_and_stable_order_regardless_of_insertion_order() {
    let mut s = Service::new();
    let error = s.select_personal_workspace_image().unwrap_err();
    assert_eq!(error.status_code(), StatusCode::SERVICE_UNAVAILABLE);
    s.allowed_images
        .insert("a".into(), "workspace:local".into());
    assert_eq!(s.select_personal_workspace_image().unwrap().0, "a");
    for seq in [["c", "b"], ["b", "c"]] {
        for id in seq {
            s.allowed_images
                .insert(id.to_owned(), format!("Unleash-worker:{id}"));
        }
        assert_eq!(
            s.select_personal_workspace_image().unwrap(),
            ("b".into(), "Unleash-worker:b".into())
        );
    }
}
'''

if __name__ == '__main__':
    sys.exit(main())
