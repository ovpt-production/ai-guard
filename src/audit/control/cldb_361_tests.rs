//! CLDB-361: historical worker quota check during control replay must not
//! re-scan `worker_mutations` in O(N^2) for every prior worker admission.
use super::*;
use crate::audit::decision_codec;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use uuid::Uuid;

const WORKER_CPU_MILLIS: u32 = 2000;
const WORKER_MEMORY_BYTES: u64 = 1 << 30;
const EVENTS_DDL: &str = "CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,received_at TEXT NOT NULL,prev_hash TEXT NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL,kind TEXT NOT NULL,agent_id TEXT,sandbox_id TEXT,project_id TEXT,decision TEXT)";
const QUOTA_DDL: &str =
    "CREATE TABLE quota(id INTEGER PRIMARY KEY CHECK(id=1),bytes INTEGER NOT NULL)";

fn open_v2_db() -> anyhow::Result<(Connection, String)> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(&format!(
        "PRAGMA foreign_keys=ON; PRAGMA user_version=2; {EVENTS_DDL}; {QUOTA_DDL}; INSERT INTO quota(id,bytes) VALUES(1,0);"
    ))?;
    let tx = db.transaction()?;
    initialize(&tx, 100_000, &Redactor::new(vec![]))?;
    tx.commit()?;
    let namespace: String = db.query_row(
        "SELECT namespace_uuid FROM control_meta WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    Ok((db, namespace))
}

fn append_event(db: &Connection, event: Event) -> anyhow::Result<StoredEvent> {
    let (last, prev) = audit_head(db)?;
    let payload = serde_json::to_string(&event)?;
    let seq = last + 1;
    let received = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let hash = super::super::digest(seq, &received, &prev, &payload);
    db.execute(
        "INSERT INTO events(seq,id,received_at,prev_hash,hash,payload,kind) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![seq, event.id, received, prev, hash, payload, event.kind],
    )?;
    db.execute(
        "UPDATE quota SET bytes=bytes+?1 WHERE id=1",
        [i64::try_from(payload.len())?],
    )?;
    Ok(StoredEvent {
        seq,
        received_at: received,
        prev_hash: prev,
        hash,
        event,
    })
}

fn admit_worker_with_usage(
    db: &Connection,
    namespace: &str,
    usage: &QuotaUsageV1,
) -> anyhow::Result<WorkerV1> {
    let session = Uuid::new_v4().to_string();
    let request = DecisionRequest {
        request_id: Uuid::new_v4().to_string(),
        profile: "strict".into(),
        command: CommandSpec {
            argv: vec!["/usr/bin/id".into()],
            cwd: "/workspace".into(),
        },
        project_id: None,
        sandbox_id: None,
        agent_id: None,
        session_id: Some(session.clone()),
        correlation_id: None,
        trace_id: None,
        human_approved: false,
        approval_hash: None,
        execution_mode: None,
        provider_resolution: None,
    };
    let policy = policy::Policy::default();
    let decision = policy::evaluate(&policy, &request);
    assert_eq!(decision.outcome, Outcome::Allow);
    let request_hash = policy::request_hash(&request);
    let decision_stored = append_event(
        db,
        decision_codec::build_event(&request, &request_hash, decision.clone(), Value::Null)?,
    )?;
    let admission = AdmissionV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        receipt: DecisionReceiptV1 {
            version: 1,
            request_id: request.request_id.clone(),
            request_hash,
            phase: DecisionPhaseV1::Initial,
            audit_seq: decision_stored.seq,
            audit_hash: decision_stored.hash,
        },
        launch: LaunchSpecV1 {
            conversation: None,
            version: 1,
            session_id: session.clone(),
            command: request.command.clone(),
            profile: request.profile.clone(),
            runtime_kind: RuntimeKindV1::Docker,
            authority_id: Uuid::new_v4().to_string(),
            image_ref: "worker:fixture".into(),
            image_id: format!("sha256:{}", "a".repeat(64)),
            network: NetworkV1::None,
            cpu_millis: WORKER_CPU_MILLIS,
            memory_bytes: WORKER_MEMORY_BYTES,
            pids_limit: 256,
            timeout_seconds: 90,
            security_preset: SecurityPresetV1::FixedSandboxV2,
            restart_policy: RestartPolicyV1::No,
            workspace_manifest_digest: "b".repeat(64),
            workspace_import_policy_version: 1,
            provider: "generic".into(),
            capture_output: false,
            credential_binding_id: None,
            credential_names: vec![],
            provider_resolution: None,
            egress: None,
        },
        decision_request: request,
    };
    let record =
        worker_admission::build_record(&admission, &policy, decision, Value::Null, usage, || {
            Ok((
                namespace.into(),
                Uuid::new_v4().to_string(),
                Uuid::new_v4().to_string(),
            ))
        })?;
    let worker = record.worker.clone().context("fixture admission refused")?;
    let mut ev = Event::new("control.worker.transition");
    ev.session_id = Some(session);
    ev.data = serde_json::to_value(&record)?;
    let stored = append_event(db, ev)?;
    execute_row(
        db,
        "INSERT INTO workers(worker_id,admission_operation_id,request_id,session_id,state,quota_held,cpu_millis,memory_bytes,revision,snapshot_json,snapshot_hash,last_event_seq) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        worker_row(&worker, stored.seq)?,
    )?;
    execute_row(
        db,
        "INSERT INTO worker_attempts(attempt_id,worker_id,authority_id,stable_name,volume_name,container_id,create_operation_id,start_operation_id,start_emitter_id,snapshot_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        attempt_row(&worker)?,
    )?;
    execute_row(
        db,
        "INSERT INTO worker_mutations(operation_id,worker_id,action,input_hash,event_seq) VALUES(?1,?2,?3,?4,?5)",
        mutation_row(&record, stored.seq),
    )?;
    Ok(worker)
}

fn cancel_worker(db: &Connection, worker: WorkerV1) -> anyhow::Result<WorkerV1> {
    let mutation = WorkerMutationV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        worker_id: worker.worker_id.clone(),
        attempt_id: worker.attempt.attempt_id.clone(),
        expected_revision: worker.revision,
        transition: WorkerTransitionV1::CancelReserved,
    };
    let input_hash = worker_transition::validate_input(&mutation, &Redactor::new(vec![]))?;
    let record = worker_transition::build_record(worker, &mutation, input_hash)?;
    let updated = record.worker.clone().context("cancelled worker missing")?;
    let mut ev = Event::new("control.worker.transition");
    ev.session_id = Some(updated.launch.session_id.clone());
    ev.data = serde_json::to_value(&record)?;
    let stored = append_event(db, ev)?;
    let mut row = worker_row(&updated, stored.seq)?;
    row.push(integer(
        record
            .previous_revision
            .context("missing previous revision")?,
    )?);
    execute_row(
        db,
        "UPDATE workers SET admission_operation_id=?2,request_id=?3,session_id=?4,state=?5,quota_held=?6,cpu_millis=?7,memory_bytes=?8,revision=?9,snapshot_json=?10,snapshot_hash=?11,last_event_seq=?12 WHERE worker_id=?1 AND revision=?13",
        row,
    )?;
    execute_row(
        db,
        "UPDATE worker_attempts SET worker_id=?2,authority_id=?3,stable_name=?4,volume_name=?5,container_id=?6,create_operation_id=?7,start_operation_id=?8,start_emitter_id=?9,snapshot_json=?10 WHERE attempt_id=?1",
        attempt_row(&updated)?,
    )?;
    execute_row(
        db,
        "INSERT INTO worker_mutations(operation_id,worker_id,action,input_hash,event_seq) VALUES(?1,?2,?3,?4,?5)",
        mutation_row(&record, stored.seq),
    )?;
    Ok(updated)
}

fn build_history(worker_count: usize) -> anyhow::Result<Connection> {
    let (db, namespace) = open_v2_db()?;
    let quota = QuotaPolicyV1 {
        version: 1,
        max_active_workers: 100,
        max_cpu_millis: 200_000,
        max_memory_bytes: 100 * WORKER_MEMORY_BYTES,
        max_timeout_seconds: 3600,
    };
    let mut usage = QuotaUsageV1 {
        policy: quota,
        held_workers: 0,
        held_cpu_millis: 0,
        held_memory_bytes: 0,
    };
    for i in 0..worker_count {
        let worker = admit_worker_with_usage(&db, &namespace, &usage)?;
        usage.held_workers += 1;
        usage.held_cpu_millis += u64::from(WORKER_CPU_MILLIS);
        usage.held_memory_bytes += WORKER_MEMORY_BYTES;
        if i % 2 == 0 {
            cancel_worker(&db, worker)?;
            usage.held_workers -= 1;
            usage.held_cpu_millis -= u64::from(WORKER_CPU_MILLIS);
            usage.held_memory_bytes -= WORKER_MEMORY_BYTES;
        }
    }
    Ok(db)
}

fn measure_worker_mutation_scans(db: &mut Connection) -> anyhow::Result<usize> {
    let scans = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&scans);
    db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, sql) = event
                && sql.contains("FROM worker_mutations")
                && sql.contains("event_seq<?")
            {
                counter.fetch_add(1, Ordering::Relaxed);
            }
        }),
    )?;
    let result = validate_after_chain(db);
    db.trace_v2(TraceEventCodes::empty(), None::<fn(TraceEvent<'_>)>)?;
    result?;
    Ok(scans.load(Ordering::Relaxed))
}

#[test]
fn cldb_361_control_replay_checks_historical_quota_without_quadratic_worker_rescans()
-> anyhow::Result<()> {
    // 1. Linearity: replaying 20 and 60 admitted workers must not re-query worker_mutations per admission.
    let mut db20 = build_history(20)?;
    let scans_20 = measure_worker_mutation_scans(&mut db20)?;
    let mut db60 = build_history(60)?;
    let scans_60 = measure_worker_mutation_scans(&mut db60)?;
    assert!(
        scans_20 == 0 && scans_60 == 0,
        "CLDB-361: control replay re-reads worker_mutations per admission (20 workers => {scans_20} scans, 60 workers => {scans_60} scans)"
    );

    // 2. Witness: cancelling a reserved worker releases its held quota so a second worker fits exact max_active_workers=1.
    let (db_release, ns_release) = open_v2_db()?;
    let empty_tight = QuotaUsageV1 {
        policy: QuotaPolicyV1 {
            version: 1,
            max_active_workers: 1,
            max_cpu_millis: WORKER_CPU_MILLIS,
            max_memory_bytes: WORKER_MEMORY_BYTES,
            max_timeout_seconds: 3600,
        },
        held_workers: 0,
        held_cpu_millis: 0,
        held_memory_bytes: 0,
    };
    let first = admit_worker_with_usage(&db_release, &ns_release, &empty_tight)?;
    cancel_worker(&db_release, first)?;
    admit_worker_with_usage(&db_release, &ns_release, &empty_tight)?;
    validate_after_chain(&db_release)?;

    // 3. Witness: a forged admission exceeding held worker count is still rejected.
    let (db_over_count, ns_count) = open_v2_db()?;
    let count_tight = QuotaUsageV1 {
        policy: QuotaPolicyV1 {
            version: 1,
            max_active_workers: 1,
            max_cpu_millis: WORKER_CPU_MILLIS * 2,
            max_memory_bytes: WORKER_MEMORY_BYTES * 2,
            max_timeout_seconds: 3600,
        },
        held_workers: 0,
        held_cpu_millis: 0,
        held_memory_bytes: 0,
    };
    admit_worker_with_usage(&db_over_count, &ns_count, &count_tight)?;
    admit_worker_with_usage(&db_over_count, &ns_count, &count_tight)?;
    let err = validate_after_chain(&db_over_count)
        .expect_err("forged admission exceeding active worker quota must be rejected");
    assert!(
        err.to_string()
            .contains("exceeds historical shared tenant quota"),
        "unexpected error for over-count admission: {err:#}"
    );

    // 4. Witness: a forged admission exceeding held CPU quota (within worker count) is still rejected.
    let (db_over_cpu, ns_cpu) = open_v2_db()?;
    let cpu_tight = QuotaUsageV1 {
        policy: QuotaPolicyV1 {
            version: 1,
            max_active_workers: 2,
            max_cpu_millis: WORKER_CPU_MILLIS + 500,
            max_memory_bytes: WORKER_MEMORY_BYTES * 2,
            max_timeout_seconds: 3600,
        },
        held_workers: 0,
        held_cpu_millis: 0,
        held_memory_bytes: 0,
    };
    admit_worker_with_usage(&db_over_cpu, &ns_cpu, &cpu_tight)?;
    admit_worker_with_usage(&db_over_cpu, &ns_cpu, &cpu_tight)?;
    let err = validate_after_chain(&db_over_cpu)
        .expect_err("forged admission exceeding held CPU quota must be rejected");
    assert!(
        err.to_string()
            .contains("exceeds historical shared tenant quota"),
        "unexpected error for over-CPU admission: {err:#}"
    );

    // 5. Witness: a forged admission exceeding held memory quota (within count & CPU) is still rejected.
    let (db_over_mem, ns_mem) = open_v2_db()?;
    let mem_tight = QuotaUsageV1 {
        policy: QuotaPolicyV1 {
            version: 1,
            max_active_workers: 2,
            max_cpu_millis: WORKER_CPU_MILLIS * 2,
            max_memory_bytes: WORKER_MEMORY_BYTES + 1,
            max_timeout_seconds: 3600,
        },
        held_workers: 0,
        held_cpu_millis: 0,
        held_memory_bytes: 0,
    };
    admit_worker_with_usage(&db_over_mem, &ns_mem, &mem_tight)?;
    admit_worker_with_usage(&db_over_mem, &ns_mem, &mem_tight)?;
    let err = validate_after_chain(&db_over_mem)
        .expect_err("forged admission exceeding held memory quota must be rejected");
    assert!(
        err.to_string()
            .contains("exceeds historical shared tenant quota"),
        "unexpected error for over-memory admission: {err:#}"
    );
    Ok(())
}
