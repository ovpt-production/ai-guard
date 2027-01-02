"""Offline branch tests against the checked-out AI-Guard Rust code: retour.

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
DEPS_NEEDED = ['agentsandbox', 'anyhow', 'chrono', 'hex', 'serde', 'serde_json', 'sha2', 'tokio', 'uuid']
SPANS = {'src/model.rs': [(1, 2), (19, 61), (106, 205)],
 'src/control.rs': [(39, 49),
                    (55, 61),
                    (80, 84),
                    (104, 142),
                    (149, 169),
                    (176, 178),
                    (255, 361),
                    (371, 401),
                    (417, 471)],
 'src/audit/worker_admission.rs': [(16, 30), (148, 157)],
 'src/audit/worker_transition.rs': [(93, 104), (112, 158), (171, 387), (484, 635)],
 'src/broker/cold_terminal.rs': [(312, 372), (392, 403)],
 'src/broker/terminal_facts.rs': [(1, 45)],
 'src/runner.rs': [(1926, 1930)],
 'src/runtime.rs': [(866, 871)],
 'src/runner/broker/executor/cancelled.rs': [(63, 100)],
 'src/runner/broker/executor/results.rs': [(10, 22),
                                           (24, 24),
                                           (27, 32),
                                           (34, 71),
                                           (89, 102),
                                           (134, 173),
                                           (380, 467),
                                           (469, 469),
                                           (601, 608),
                                           (610, 613),
                                           (626, 626),
                                           (636, 670),
                                           (780, 804),
                                           (806, 825)]}
ADAPTERS = {'src/audit/worker_transition.rs': {105: 'pub fn '
                                         'request_stamp(m:&WorkerMutationV1)->Result<String>{mutation_hash(m)}'},
 'src/broker/cold_terminal.rs': {311: 'pub fn '
                                      'same_coverage(coverage:CoverageFactsV1,result:BatchResultFactsV1,result_event:&Event,context:&RunPlan,admission:&WorkerV1)->Result<()>{',
                                 404: 'pub fn '
                                      'checked_status(w:&WorkerV1)->Result<()>{allocation_state(w)}'},
 'src/runner/broker/executor/results.rs': {25: 'fn compare(&self,draft:&Draft)->Result<()>{',
                                           72: 'Ok(())}}',
                                           379: 'impl Execution {fn prepare(&self, '
                                                'draft:&Draft,terminal:&RuntimeObservationV1,transport:&Captured,live_activity:bool)->Result<Vec<Event>>{',
                                           470: 'Ok(events)}',
                                           635: 'let observed=facts.observation.clone();',
                                           805: 'let control_only=();',
                                           826: '}'}}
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
                                              binary,"-instr-profile="+str(prof),*[str(work/k) for k in ranges]],cwd=work))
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-retour-") as dirname:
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
use agentsandbox::{adapters, redaction};
use anyhow::{Context, Result, anyhow, ensure};
use redaction::Redactor;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use uuid::Uuid;
mod model {
    include!("src/model.rs");
}
use model::{CommandSpec, Event, StoredEvent};
mod control {
    use super::*;
    include!("src/control.rs");
}
use control::*;
include!("src/audit/worker_admission.rs");
mod audit {
    use super::*;
    include!("src/audit/worker_transition.rs");
}
use audit::*;
mod runtime {
    pub type ContainerObservation = super::RuntimeObservationV1;
    include!("src/runtime.rs");
}
#[path = "src/broker/terminal_facts.rs"]
mod facts;
use facts::*;
mod broker {
    pub mod cold_terminal {
        use crate::*;
        include!("src/broker/cold_terminal.rs");
    }
}
mod stops {
    use crate::*;
    include!("src/runner/broker/executor/cancelled.rs");
}
fn id(n: u128) -> String {
    Uuid::from_u128(n).to_string()
}
fn digest() -> String {
    "a".repeat(64)
}
fn worker(n: u128) -> WorkerV1 {
    WorkerV1 {
        worker_id: id(n),
        admission_operation_id: id(n + 1000),
        request_id: id(n + 2000),
        receipt: DecisionReceiptV1 {
            version: 1,
            request_id: id(n + 2000),
            request_hash: digest(),
            phase: DecisionPhaseV1::Initial,
            audit_seq: 1,
            audit_hash: digest(),
        },
        launch: LaunchSpecV1 {
            version: 1,
            session_id: id(n + 3000),
            command: CommandSpec {
                argv: vec!["sample".into()],
                cwd: "workspace".into(),
            },
            profile: "demo".into(),
            runtime_kind: RuntimeKindV1::Docker,
            authority_id: "demo-runtime".into(),
            image_ref: "sample:r1".into(),
            image_id: format!("sha256:{}", digest()),
            network: NetworkV1::None,
            cpu_millis: 1250,
            memory_bytes: 268_435_456,
            pids_limit: 128,
            timeout_seconds: 3600,
            security_preset: SecurityPresetV1::FixedSandboxV2,
            restart_policy: RestartPolicyV1::No,
            workspace_manifest_digest: digest(),
            workspace_import_policy_version: 1,
            provider: "sample".into(),
            capture_output: false,
            credential_binding_id: None,
            credential_names: vec![],
            egress: None,
        },
        spec_hash: digest(),
        policy_hash: digest(),
        state: WorkerStateV1::Reserved,
        quota_held: true,
        revision: 1,
        attempt: WorkerAttemptV1 {
            attempt_id: id(n + 4000),
            stable_name: format!("worker-{n}"),
            volume_name: format!("volume-{n}"),
            container_id: None,
            created_inspection: None,
            create_operation_id: None,
            start_operation_id: None,
            start_emitter_id: None,
        },
        observed_started_at: None,
        allocation_inconsistent: false,
        last_observation: None,
        unknown_reason: None,
        cleanup_removed: None,
        cleanup_error: None,
    }
}
fn inspection(w: &WorkerV1) -> RuntimeInspectionV1 {
    RuntimeInspectionV1 {
        authority_id: w.launch.authority_id.clone(),
        runtime_kind: w.launch.runtime_kind,
        container_id: format!("{:064x}", Uuid::parse_str(&w.worker_id).unwrap().as_u128()),
        stable_name: w.attempt.stable_name.clone(),
        volume_name: w.attempt.volume_name.clone(),
        image_id: w.launch.image_id.clone(),
        spec_hash: w.spec_hash.clone(),
        cpu_millis: w.launch.cpu_millis,
        memory_bytes: w.launch.memory_bytes,
        pids_limit: w.launch.pids_limit,
        network: w.launch.network,
        security_preset: w.launch.security_preset,
        restart_policy: w.launch.restart_policy,
    }
}
const START: &str = "2026-12-31T23:59:59.999999999Z";
const END: &str = "2027-01-01T00:00:01.000000001Z";
const SEEN: &str = "2027-01-01T00:00:02Z";
fn obs(w: &WorkerV1) -> RuntimeObservationV1 {
    RuntimeObservationV1 {
        inspection: inspection(w),
        observed_at: SEEN.into(),
        status: RuntimeStatusV1::Exited,
        running: Some(false),
        started_at: Some(START.into()),
        finished_at: Some(END.into()),
        exit_code: Some(0),
        oom_killed: Some(false),
        restart_count: Some(0),
    }
}
fn live(w: &WorkerV1) -> RuntimeObservationV1 {
    RuntimeObservationV1 {
        status: RuntimeStatusV1::Running,
        running: Some(true),
        finished_at: None,
        exit_code: None,
        ..obs(w)
    }
}
fn observation(incoming: RuntimeObservationV1) -> WorkerTransitionV1 {
    WorkerTransitionV1::Observe {
        observation: incoming,
    }
}
fn mutation(w: &WorkerV1, step: WorkerTransitionV1) -> WorkerMutationV1 {
    let index = Uuid::parse_str(&w.worker_id).unwrap().as_u128();
    WorkerMutationV1 {
        operation_id: id(1_000_000 + index * 100 + w.revision as u128),
        version: 1,
        worker_id: w.worker_id.clone(),
        attempt_id: w.attempt.attempt_id.clone(),
        expected_revision: w.revision,
        transition: step,
    }
}
fn sequence(w: &WorkerV1) -> Vec<WorkerTransitionV1> {
    use WorkerTransitionV1::*;
    vec![
        Prepare,
        CreateIssued,
        Created {
            inspection: inspection(w),
        },
        StartClaim {
            emitter_id: id(6000),
        },
    ]
}
fn started(n: u128) -> WorkerV1 {
    let mut w = worker(n);
    for step in sequence(&w) {
        w = advance(&w, step);
    }
    w
}
fn stored(seq: i64) -> StoredEvent {
    StoredEvent {
        seq,
        received_at: SEEN.into(),
        prev_hash: digest(),
        hash: digest(),
        event: Event::new("control.worker.transition"),
    }
}
fn advance(w: &WorkerV1, step: WorkerTransitionV1) -> WorkerV1 {
    expected_worker_transition(w, &mutation(w, step)).unwrap()
}
#[derive(Clone)]
enum Operation {
    Initial,
    WorkerMutation {
        request: WorkerMutationV1,
        response: Option<MutationResultV1>,
    },
}
impl Operation {
    fn has_response(&self) -> bool {
        matches!(
            self,
            Self::Initial
                | Self::WorkerMutation {
                    response: Some(_),
                    ..
                }
        )
    }
}
#[derive(Clone)]
struct Request {
    command: CommandSpec,
    session_id: Option<String>,
    project_id: Option<String>,
    sandbox_id: Option<String>,
    agent_id: Option<String>,
    correlation_id: Option<String>,
    trace_id: Option<String>,
}
#[derive(Clone)]
struct RunPlan {
    request: Request,
}
#[derive(Clone)]
struct Options {
    capture_output: bool,
    provider: String,
}
#[derive(Clone)]
struct Run {
    plan: RunPlan,
    flags: Options,
}
impl Run {
    fn options(&self) -> &Options {
        &self.flags
    }
    fn session(&self) -> Uuid {
        Uuid::from_u128(2)
    }
}
#[derive(Clone)]
struct Draft {
    operations: Vec<Operation>,
    worker: WorkerV1,
    run: Run,
}
impl Draft {
    fn worker(&self) -> Result<&WorkerV1> {
        Ok(&self.worker)
    }
}
fn job(running: bool, captures: bool) -> Draft {
    let mut w = started(4);
    w.launch.capture_output = captures;
    let mut records = vec![Operation::Initial];
    let mut steps = vec![observation(live(&w))];
    if !running {
        steps.push(observation(obs(&w)));
    }
    for (i, s) in steps.into_iter().enumerate() {
        let req = mutation(&w, s);
        let record = build_record(w.clone(), &req, request_stamp(&req).unwrap()).unwrap();
        let response = committed_result(&stored(51 + i as i64), &record).unwrap();
        w = response.worker.clone();
        records.push(Operation::WorkerMutation {
            request: req,
            response: Some(response),
        });
    }
    Draft {
        operations: records,
        worker: w.clone(),
        run: Run {
            plan: RunPlan {
                request: Request {
                    command: w.launch.command.clone(),
                    session_id: Some(id(2)),
                    project_id: None,
                    sandbox_id: None,
                    agent_id: Some("demo".into()),
                    correlation_id: None,
                    trace_id: None,
                },
            },
            flags: Options {
                capture_output: captures,
                provider: "codex".into(),
            },
        },
    }
}
struct Captured {
    stdout: runtime::Capture,
    stderr: runtime::Capture,
    transport_exit_code: Option<i32>,
    duration_ms: u128,
}
fn text_data(n: usize, truncate: bool) -> Captured {
    let mut bytes = b"{\"type\":\"turn.started\"}\n".repeat(n);
    if truncate {
        bytes.extend_from_slice(b"{\"type\":");
    }
    let total = bytes.len() as u64 + u64::from(truncate) * 4;
    Captured {
        stdout: runtime::Capture {
            bytes,
            total_bytes: total,
            truncated: truncate,
        },
        stderr: runtime::Capture {
            bytes: b"notice".to_vec(),
            truncated: false,
            total_bytes: 6,
        },
        transport_exit_code: Some(0),
        duration_ms: 9_007_199_254_740_993,
    }
}
#[derive(Clone)]
struct Item {
    payload: Event,
    seq: Option<i64>,
}
impl Item {
    fn event(&self) -> &Event {
        &self.payload
    }
    fn event_id(&self) -> String {
        self.payload.id.clone()
    }
    fn audit_seq(&self) -> Option<i64> {
        self.seq
    }
}
#[derive(Clone)]
struct Snapshot(Vec<Item>);
impl Snapshot {
    fn events(&self) -> &[Item] {
        &self.0
    }
}
#[derive(Clone)]
struct Job(Option<Snapshot>);
impl Job {
    fn broker_checkpoint_v4(&self) -> Option<&Snapshot> {
        self.0.as_ref()
    }
}
struct Mode;
impl Mode {
    fn full3(&self) -> Option<()> {
        Some(())
    }
}
#[derive(Default)]
struct Writer {
    replies: Mutex<Vec<Vec<(String, i64)>>>,
    unavailable: Mutex<bool>,
}
impl Writer {
    async fn acknowledge_events(&self, _: Uuid, entries: Vec<(String, i64)>) -> Result<()> {
        ensure!(!*self.unavailable.lock().unwrap(), "offline");
        self.replies.lock().unwrap().push(entries);
        Ok(())
    }
}
struct Executor {
    enforcer: Mode,
    writer: Writer,
}
struct Receiver {
    log: Mutex<Vec<(String, String)>>,
    answers: Mutex<std::collections::VecDeque<Result<i64>>>,
    format: Redactor,
}
impl Receiver {
    fn redactor(&self) -> &Redactor {
        &self.format
    }
    async fn post_worker_event(&self, _: Option<(&str, &str)>, e: &Event, _: ()) -> Result<i64> {
        self.log
            .lock()
            .unwrap()
            .push((e.id.clone(), serde_json::to_string(e)?));
        self.answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok(77))
    }
}
struct Execution {
    current: Job,
    task: Draft,
    executor: Executor,
    control: Receiver,
    operation: Uuid,
}
impl Execution {
    async fn load(&self) -> Result<(Job, Draft)> {
        Ok((self.current.clone(), self.task.clone()))
    }
    fn sample(draft: Draft) -> Self {
        Self {
            current: Job(None),
            task: draft,
            executor: Executor {
                enforcer: Mode,
                writer: Writer::default(),
            },
            control: Receiver {
                log: Mutex::new(vec![]),
                answers: Mutex::default(),
                format: Redactor::new(vec![]),
            },
            operation: Uuid::from_u128(1),
        }
    }
    fn entries(&mut self, rows: Vec<Event>) {
        self.current = Job(Some(Snapshot(
            rows.into_iter()
                .map(|payload| Item { payload, seq: None })
                .collect(),
        )));
    }
    fn sent(&self) -> Vec<(String, String)> {
        self.control.log.lock().unwrap().clone()
    }
}
mod runner {
    use super::*;
    include!("src/runner.rs");
    mod completion {
        use super::*;
        include!("src/runner/broker/executor/results.rs");
        fn run<T>(future: impl std::future::Future<Output = T>) -> T {
            tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .block_on(future)
        }
        fn output(e: &Execution, n: usize, cut: bool, live: bool) -> Vec<Event> {
            e.prepare(&e.task, &obs(&e.task.worker), &text_data(n, cut), live)
                .unwrap()
        }
        fn persisted(e: &Execution, events: &[Event]) -> Result<()> {
            let state = PreparedCaptureV1 {
                full3_capture_v1: events.to_owned(),
            };
            state.compare(&e.task)?;
            let coverage: CoverageFactsV1 =
                serde_json::from_value(events[events.len() - 2].data.clone())?;
            let result = serde_json::from_value(events.last().unwrap().data.clone())?;
            broker::cold_terminal::same_coverage(
                coverage,
                result,
                events.last().unwrap(),
                &e.task.run.plan,
                &e.task.worker,
            )
        }
        #[test]
        fn archived_and_live_results_keep_one_delivery_and_exact_transport_totals() {
            for keep in [false, true] {
                let e = Execution::sample(job(false, keep));
                for (n, short, live_activity, expected_count) in [
                    (0, false, false, 0),
                    (3, true, false, 3),
                    (499, false, false, 499),
                    (500, false, false, 500),
                    (501, true, false, 500),
                    (4, true, true, 0),
                ] {
                    let rows = output(&e, n, short, live_activity);
                    persisted(&e, &rows).unwrap();
                    assert_eq!(rows.len(), expected_count + 2);
                    let last = rows.last().unwrap();
                    let cov = &rows[expected_count];
                    assert_eq!(cov.data["normalized_events"], expected_count);
                    assert_eq!(cov.data["event_limit_reached"], expected_count == 500);
                    assert_eq!(cov.data["raw_output_capture"], keep);
                    assert_eq!(cov.data["stdout_truncated"], short);
                    assert_eq!(cov.data["unterminated_final_line_omitted"], short);
                    assert_eq!(last.kind, "broker.batch.result");
                    let tx = &last.data["transport"];
                    assert_eq!(tx["duration_ms_decimal"], "9007199254740993");
                    assert_eq!(
                        tx["stdout"]["total_bytes"],
                        text_data(n, short).stdout.total_bytes
                    );
                    assert_eq!(tx["stderr"]["total_bytes"], 6);
                    assert_eq!(tx["stderr"]["text"].is_string(), keep);
                    assert_eq!(
                        rows[..expected_count]
                            .iter()
                            .filter(|x| x.kind == "session.declared")
                            .count(),
                        expected_count
                    );
                    let wrapped = serde_json::to_value(&PreparedCaptureV1 {
                        full3_capture_v1: rows.clone(),
                    })
                    .unwrap();
                    assert_eq!(
                        retained_result(&wrapped).unwrap(),
                        &serde_json::to_value(last).unwrap()
                    );
                }
            }
        }
        #[test]
        fn text_and_byte_truncation_are_independent_for_terminal_capture() {
            let e = Execution::sample(job(false, true));
            for bytes in [8191, 8192, 8193] {
                let mut sample = text_data(0, false);
                sample.stdout.bytes = vec![b'a'; bytes];
                sample.stdout.total_bytes = bytes as u64;
                let rows = e
                    .prepare(&e.task, &obs(&e.task.worker), &sample, false)
                    .unwrap();
                let payload = &rows.last().unwrap().data["transport"]["stdout"];
                assert_eq!(payload["total_bytes"], bytes);
                assert_eq!(payload["truncated"], false);
                assert_eq!(payload["text_clipped"], bytes > 8192);
                let value = payload["text"].as_str().unwrap();
                if bytes <= 8192 {
                    assert_eq!(value, "a".repeat(bytes));
                } else {
                    assert_eq!(value, format!("{}…[truncated]", "a".repeat(8192)));
                }
            }
        }
        #[test]
        fn a_missing_or_mismatched_counter_is_not_a_complete_coverage_record() {
            let e = Execution::sample(job(false, true));
            let sample = output(&e, 2, false, false);
            persisted(&e, &sample).unwrap();
            for (position, field, bad) in [
                (2, "/version", json!(0)),
                (2, "/normalized_events", json!(3)),
                (2, "/normalized_events", Value::Null),
                (2, "/maximum_events", json!(499)),
                (2, "/event_limit_reached", json!(true)),
                (2, "/stdout_truncated", json!(true)),
                (2, "/unterminated_final_line_omitted", Value::Null),
                (2, "/raw_output_capture", json!(false)),
                (3, "/version", json!(0)),
                (3, "/transport/stdout/text", Value::Null),
                (3, "/transport/stdout/text_clipped", Value::Null),
                (3, "/transport/stderr/text", Value::Null),
                (3, "/transport/stderr/text_clipped", Value::Null),
            ] {
                let mut rows = sample.clone();
                *rows[position].data.pointer_mut(field).unwrap() = bad;
                assert!(
                    PreparedCaptureV1 {
                        full3_capture_v1: rows
                    }
                    .compare(&e.task)
                    .is_err(),
                    "field {field}"
                );
            }
            for i in 0..5 {
                let mut rows = sample.clone();
                match i {
                    0 => rows[2].kind = "unknown".into(),
                    1 => rows[2].coverage = "observed".into(),
                    2 => rows[3].command = None,
                    3 => rows[2].command = rows[3].command.clone(),
                    _ => rows[0].kind = "observer.coverage".into(),
                };
                assert!(
                    PreparedCaptureV1 {
                        full3_capture_v1: rows
                    }
                    .compare(&e.task)
                    .is_err()
                );
            }
            for rows in [vec![], vec![sample[0].clone()]] {
                assert!(
                    PreparedCaptureV1 {
                        full3_capture_v1: rows
                    }
                    .compare(&e.task)
                    .is_err()
                );
            }
            for value in [
                json!({"full3_capture_v1":[]}),
                json!({"full3_capture_v1":[{"kind":"activity"}]}),
                json!({"full3_capture_v1":[],"extra":1}),
            ] {
                assert!(retained_result(&value).is_err());
            }
            let raw = json!({"kind":"broker.batch.result"});
            assert_eq!(*retained_result(&raw).unwrap(), raw);
        }
        #[test]
        fn on_recovery_observation_only_and_fully_recorded_cases_have_separate_counters() {
            let e = Execution::sample(job(false, true));
            let mut rows = output(&e, 0, false, false);
            let mut cov = rows[0].data.clone();
            let mut result = rows[1].data.clone();
            let check = |c: &Value, r: &Value, evt: &Event| {
                broker::cold_terminal::same_coverage(
                    serde_json::from_value(c.clone()).unwrap(),
                    serde_json::from_value(r.clone()).unwrap(),
                    evt,
                    &e.task.run.plan,
                    &e.task.worker,
                )
            };
            for (field, bad) in [
                ("version", json!(0)),
                ("maximum_events", json!(42)),
                ("raw_output_capture", json!(false)),
                ("normalized_events", json!(501)),
                ("normalized_events", Value::Null),
                ("event_limit_reached", json!(true)),
                ("stdout_truncated", json!(true)),
                ("unterminated_final_line_omitted", Value::Null),
            ] {
                let mut altered = cov.clone();
                altered[field] = bad;
                assert!(check(&altered, &result, &rows[1]).is_err());
            }
            for field in [
                "/transport/stdout/text",
                "/transport/stdout/text_clipped",
                "/transport/stderr/text",
                "/transport/stderr/text_clipped",
            ] {
                let mut altered = result.clone();
                *altered.pointer_mut(field).unwrap() = Value::Null;
                assert!(check(&cov, &altered, &rows[1]).is_err());
            }
            for amount in [
                "0001",
                "1.5",
                "-1",
                "340282366920938463463374607431768211456",
            ] {
                let mut altered = result.clone();
                altered["transport"]["duration_ms_decimal"] = json!(amount);
                assert!(check(&cov, &altered, &rows[1]).is_err());
            }
            result["transport"] = Value::Null;
            rows[1].command = None;
            for name in [
                "normalized_events",
                "event_limit_reached",
                "stdout_truncated",
                "unterminated_final_line_omitted",
            ] {
                assert!(check(&cov, &result, &rows[1]).is_err());
                cov[name] = Value::Null;
            }
            check(&cov, &result, &rows[1]).unwrap();
            rows[1].command = Some(e.task.run.plan.request.command.clone());
            assert!(check(&cov, &result, &rows[1]).is_err());
        }
        #[test]
        fn cancelled_work_requires_one_terminal_reply_and_an_acknowledged_start() {
            let d = job(true, false);
            assert!(has_acknowledged_running(&d, &d.worker));
            let mut ended = d.clone();
            ended.worker.state = WorkerStateV1::Terminal;
            ended.worker.quota_held = false;
            assert!(has_acknowledged_running(&ended, &ended.worker));
            assert!(
                stops::pending_terminal_observation(&d.operations, &d.worker)
                    .unwrap()
                    .is_none()
            );
            for step in [
                WorkerTransitionV1::Stop,
                observation(live(&d.worker)),
                observation(RuntimeObservationV1 {
                    running: Some(true),
                    ..obs(&d.worker)
                }),
                observation(RuntimeObservationV1 {
                    finished_at: None,
                    ..obs(&d.worker)
                }),
            ] {
                let op = Operation::WorkerMutation {
                    request: mutation(&d.worker, step),
                    response: None,
                };
                assert!(stops::pending_terminal_observation(&[op], &d.worker).is_err());
            }
            let pending = Operation::WorkerMutation {
                request: mutation(&d.worker, observation(obs(&d.worker))),
                response: None,
            };
            let mut pending_queue = d.operations.clone();
            pending_queue.push(pending.clone());
            let (_, sample) = stops::pending_terminal_observation(&pending_queue, &d.worker)
                .unwrap()
                .unwrap();
            assert_eq!(*sample, obs(&d.worker));
            pending_queue.push(pending);
            assert!(stops::pending_terminal_observation(&pending_queue, &d.worker).is_err());
        }
        #[test]
        fn previously_acknowledged_start_does_not_depend_on_the_final_recheck() {
            let clean = job(true, false);
            assert!(has_acknowledged_running(&clean, &clean.worker));
            for field in 0..8 {
                let mut d = clean.clone();
                let Operation::WorkerMutation { request, response } =
                    d.operations.last_mut().unwrap()
                else {
                    panic!()
                };
                let r = response.as_mut().unwrap();
                match field {
                    0 => r.worker.state = WorkerStateV1::Created,
                    1 => r.worker.quota_held = false,
                    2 => r.worker.last_observation = None,
                    3 => r.worker.observed_started_at = None,
                    4 => {
                        r.worker.observed_started_at = None;
                        d.worker.observed_started_at = None;
                    }
                    5 => request.transition = WorkerTransitionV1::Stop,
                    6 => {
                        r.worker.attempt.start_operation_id = None;
                        d.worker.attempt.start_operation_id = None;
                    }
                    _ => *response = None,
                };
                assert!(!has_acknowledged_running(&d, &d.worker));
            }
        }
        #[test]
        fn worker_result_waits_for_terminal_observation_and_then_the_exact_receipt() {
            let mut e = Execution::sample(job(true, false));
            let rows = output(&e, 1, false, false);
            e.entries(rows.clone());
            run(e.replay_events()).unwrap();
            assert_eq!(e.sent().len(), 2);
            assert_eq!(e.executor.writer.replies.lock().unwrap()[0].len(), 2);
            let terminal = rows.last().unwrap();
            assert!(matches!(
                e.full3_result_deliverable(&e.task, terminal),
                Ok(EventDelivery::AwaitTerminal)
            ));
            e.task = job(false, false);
            assert!(matches!(
                e.full3_result_deliverable(&e.task, terminal),
                Ok(EventDelivery::AfterTerminal(52))
            ));
            let mut missing = e.task.clone();
            missing.operations.pop();
            assert!(e.full3_result_deliverable(&missing, terminal).is_err());
            let mut quota = e.task.clone();
            quota.worker.quota_held = true;
            assert!(matches!(
                e.full3_result_deliverable(&quota, terminal),
                Ok(EventDelivery::AwaitTerminal)
            ));
        }
        #[test]
        fn retry_after_writer_interruption_preserves_all_event_bytes_and_order() {
            let mut e = Execution::sample(job(false, false));
            let rows = output(&e, 1, false, false);
            e.entries(rows.clone());
            *e.executor.writer.unavailable.lock().unwrap() = true;
            assert!(run(e.replay_events()).is_err());
            let recorded = e.sent();
            assert_eq!(recorded.len(), 3);
            assert!(e.executor.writer.replies.lock().unwrap().is_empty());
            *e.executor.writer.unavailable.lock().unwrap() = false;
            run(e.replay_events()).unwrap();
            let history = e.sent();
            assert_eq!(&history[..3], &history[3..]);
            assert_eq!(e.executor.writer.replies.lock().unwrap().len(), 1);
            for r in &mut e.current.0.as_mut().unwrap().0 {
                r.seq = Some(77);
            }
            run(e.replay_events()).unwrap();
            assert_eq!(e.sent().len(), 6);
            assert_eq!(e.executor.writer.replies.lock().unwrap().len(), 1);
            e.current = Job(None);
            run(e.replay_events()).unwrap();
            assert_eq!(e.sent().len(), 6);
        }
        #[test]
        fn rejection_halfway_or_before_the_observation_has_no_false_acknowledgement() {
            for last in [Err(anyhow!("interruption")), Ok(51), Ok(52)] {
                let mut e = Execution::sample(job(false, false));
                let rows = output(&e, 0, false, false);
                e.entries(rows);
                *e.control.answers.lock().unwrap() = [Ok(50), last].into();
                assert!(run(e.replay_events()).is_err());
                assert!(e.executor.writer.replies.lock().unwrap().is_empty());
                assert_eq!(e.sent().len(), 2);
            }
        }
        #[test]
        fn terminal_confirmation_requires_a_complete_observation_and_a_monotone_sampling_clock() {
            let w = job(false, false).worker;
            let base = obs(&w);
            let compare = broker::cold_terminal::corroborates_terminal_sample;
            assert!(compare(Some(&base), &base));
            assert!(!compare(None, &base));
            for v in [
                RuntimeObservationV1 {
                    finished_at: None,
                    ..base.clone()
                },
                RuntimeObservationV1 {
                    observed_at: "not a time".into(),
                    ..base.clone()
                },
            ] {
                assert!(!compare(Some(&v), &base));
            }
            for v in [
                RuntimeObservationV1 {
                    observed_at: "not a time".into(),
                    ..base.clone()
                },
                RuntimeObservationV1 {
                    observed_at: "2027-01-01T00:00:01.5Z".into(),
                    ..base.clone()
                },
                RuntimeObservationV1 {
                    exit_code: Some(99),
                    ..base.clone()
                },
            ] {
                assert!(!compare(Some(&base), &v));
            }
            assert!(matches_terminal_ack(&w, base.clone()));
            assert!(!matches_terminal_ack(
                &job(true, false).worker,
                base.clone()
            ));
            let mut reserved = w.clone();
            reserved.quota_held = true;
            assert!(!matches_terminal_ack(&reserved, base));
        }
        #[test]
        fn e009_initial_allocation_and_replay_disagree_when_the_observer_clock_is_behind_the_runtime()
         {
            let previous = job(true, false).worker;
            let mut observed = obs(&previous);
            observed.observed_at = "2027-01-01T00:00:00Z".into();
            let change = mutation(&previous, observation(observed.clone()));
            let ready = build_record(previous, &change, request_stamp(&change).unwrap()).unwrap();
            let worker = ready.worker.unwrap();
            assert_eq!(worker.state, WorkerStateV1::Terminal);
            assert_eq!(ready.allocation.unwrap().duration_ns, "1000000002");
            let mut later = observed.clone();
            later.observed_at = "2027-01-01T00:00:03Z".into();
            assert!(
                matches_terminal_ack(&worker, later),
                "the ledger accepted the terminal interval; a later confirmation of the same interval was refused"
            );
        }

        #[test]
        fn the_latest_terminal_sample_requires_a_corresponding_finished_row() {
            let e = Execution::sample(job(false, true));
            let output = output(&e, 1, false, false);
            let terminal = output.last().unwrap();
            for v in 0..5 {
                let mut d = e.task.clone();
                let Operation::WorkerMutation { request, response } =
                    d.operations.last_mut().unwrap()
                else {
                    panic!()
                };
                match v {
                    0 => request.transition = WorkerTransitionV1::Stop,
                    1 => {
                        let mut o = obs(&d.worker);
                        o.finished_at = None;
                        request.transition = observation(o);
                    }
                    2 => response.as_mut().unwrap().worker.state = WorkerStateV1::Running,
                    3 => response.as_mut().unwrap().worker.quota_held = true,
                    _ => *response = None,
                }
                assert!(e.full3_result_deliverable(&d, terminal).is_err());
            }
            let mut unknown = terminal.clone();
            unknown.data["version"] = json!(2);
            assert!(e.full3_result_deliverable(&e.task, &unknown).is_err());
            let mut no_sample = e.task.clone();
            no_sample.worker.last_observation = None;
            assert!(e.full3_result_deliverable(&no_sample, terminal).is_err());
        }
        #[test]
        fn no_transport_means_no_capture_and_no_command_fact() {
            let e = Execution::sample(job(false, false));
            let rows = output(&e, 0, false, false);
            let mut cov = rows[0].data.clone();
            for n in [
                "normalized_events",
                "event_limit_reached",
                "stdout_truncated",
                "unterminated_final_line_omitted",
            ] {
                cov[n] = Value::Null;
            }
            let mut r = rows[1].data.clone();
            r["transport"] = Value::Null;
            assert!(
                broker::cold_terminal::same_coverage(
                    serde_json::from_value(cov).unwrap(),
                    serde_json::from_value(r).unwrap(),
                    &rows[1],
                    &e.task.run.plan,
                    &e.task.worker
                )
                .is_err()
            );
        }
        #[test]
        fn running_and_terminal_quota_consistency_are_complementary() {
            use WorkerStateV1::*;
            let mut w = started(31);
            for (state, held, ok) in [
                (StartIssued, true, true),
                (Running, true, true),
                (Stopping, true, true),
                (Running, false, false),
                (Terminal, false, true),
                (Terminal, true, false),
                (Cancelled, false, false),
            ] {
                w.state = state;
                w.quota_held = held;
                assert_eq!(broker::cold_terminal::checked_status(&w).is_ok(), ok);
            }
            w.state = Terminal;
            w.quota_held = false;
            w.allocation_inconsistent = true;
            assert!(broker::cold_terminal::checked_status(&w).is_err());
        }

        #[test]
        fn archive_limit_cannot_be_overwritten_by_a_future_count_even_if_it_matches_the_rows() {
            let e = Execution::sample(job(false, false));
            let mut rows = output(&e, 500, false, false);
            let item = rows[0].clone();
            rows.insert(0, item);
            rows[501].data["normalized_events"] = json!(501);
            assert!(
                PreparedCaptureV1 {
                    full3_capture_v1: rows
                }
                .compare(&e.task)
                .is_err()
            );
        }
        #[test]
        fn current_work_requires_a_running_sample_not_an_unreported_or_completed_status() {
            for change in 0..2 {
                let mut d = job(true, false);
                let Operation::WorkerMutation {
                    request,
                    response: Some(ack),
                } = d.operations.last_mut().unwrap()
                else {
                    panic!()
                };
                let WorkerTransitionV1::Observe { observation } = &mut request.transition else {
                    panic!()
                };
                if change == 0 {
                    observation.status = RuntimeStatusV1::Exited;
                } else {
                    observation.running = None;
                }
                ack.worker.last_observation = Some(observation.clone());
                assert!(!has_acknowledged_running(&d, &d.worker));
            }
        }
    }
}

#[test]
fn confirmed_removal_keeps_its_revision_when_a_late_error_is_replayed() {
    let w = job(false, true).worker;
    let failed = || WorkerTransitionV1::CleanupResult {
        removed: false,
        error: Some("busy".into()),
    };
    let success = || WorkerTransitionV1::CleanupResult {
        removed: true,
        error: None,
    };
    let first = advance(&w, failed());
    assert_eq!(first.cleanup_removed, Some(false));
    let second = advance(&first, success());
    assert_eq!(second.cleanup_removed, Some(true));
    assert_eq!(second.cleanup_error, None);
    assert_eq!(second.revision, w.revision + 2);
    for incoming in [failed(), success()] {
        assert!(expected_worker_transition(&second, &mutation(&second, incoming)).is_err());
    }
}
#[test]
fn a_running_worker_or_a_reserved_quota_cannot_publish_a_removal_receipt() {
    let running = job(true, false).worker;
    let mut reserved = job(false, false).worker;
    reserved.quota_held = true;
    for w in [running, reserved] {
        let change = mutation(
            &w,
            WorkerTransitionV1::CleanupResult {
                removed: true,
                error: None,
            },
        );
        assert!(expected_worker_transition(&w, &change).is_err());
    }
}
#[test]
fn inconsistent_completion_pairs_do_not_replace_the_terminal_fact() {
    let w = job(false, true).worker;
    for candidate in [
        WorkerTransitionV1::CleanupResult {
            removed: true,
            error: Some("busy".into()),
        },
        WorkerTransitionV1::CleanupResult {
            removed: false,
            error: None,
        },
        WorkerTransitionV1::CleanupResult {
            removed: false,
            error: Some("x".repeat(1025)),
        },
    ] {
        assert!(expected_worker_transition(&w, &mutation(&w, candidate)).is_err());
    }
    let valid = advance(
        &w,
        WorkerTransitionV1::CleanupResult {
            removed: false,
            error: Some("x".repeat(1024)),
        },
    );
    assert_eq!(valid.cleanup_error.as_ref().unwrap().len(), 1024);
    assert_eq!(valid.last_observation, w.last_observation);
}
'''

if __name__ == '__main__':
    sys.exit(main())
