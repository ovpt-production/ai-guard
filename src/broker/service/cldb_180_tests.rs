use super::*;
use crate::{
    control::{
        AdmissionV1, MutationReceiptV1, MutationResultV1, WorkerAttemptV1, WorkerMutationV1,
    },
    model::Event,
    runtime::ContainerObservation,
    workspace::{Limits, scan_workspace_archive},
};
use serde_json::json;

fn tar_with_symlink() -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Symlink);
    header.set_size(0);
    header.set_mode(0o777);
    header.set_cksum();
    builder
        .append_link(
            &mut header,
            "node_modules/.bin/tsc",
            "../typescript/bin/tsc",
        )
        .unwrap();
    builder.into_inner().unwrap()
}

fn tar_with_hardlink() -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    let data = b"hello";
    let mut file_hdr = tar::Header::new_gnu();
    file_hdr.set_size(data.len() as u64);
    file_hdr.set_mode(0o644);
    file_hdr.set_cksum();
    builder
        .append_data(&mut file_hdr, "a.txt", &data[..])
        .unwrap();

    let mut link_hdr = tar::Header::new_gnu();
    link_hdr.set_entry_type(tar::EntryType::Link);
    link_hdr.set_size(0);
    link_hdr.set_mode(0o644);
    link_hdr.set_cksum();
    builder
        .append_link(&mut link_hdr, "b.txt", "a.txt")
        .unwrap();
    builder.into_inner().unwrap()
}

fn tar_clean_file() -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    let data = b"clean-workspace-content";
    let mut hdr = tar::Header::new_gnu();
    hdr.set_size(data.len() as u64);
    hdr.set_mode(0o644);
    hdr.set_cksum();
    builder.append_data(&mut hdr, "ok.txt", &data[..]).unwrap();
    builder.into_inner().unwrap()
}

fn terminal_fixture() -> (Uuid, WorkerV1, Vec<SupervisionOperationV1>, OutboxEventV1) {
    let session = Uuid::new_v4();
    let worker_id = Uuid::new_v4().to_string();
    let attempt_id = Uuid::new_v4().to_string();
    let container_id = "a".repeat(64);
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker_intent-managed-checkpoint.json"
    ))
    .unwrap();
    let admission = AdmissionV1::deserialize(&fixture["admission"]).unwrap();
    let mut launch = admission.launch;
    launch.session_id = session.to_string();
    launch.capture_output = false;
    let raw: ContainerObservation = serde_json::from_value(json!({
        "id": container_id,
        "name": "fixture-container",
        "image_id": launch.image_id,
        "restart_count": 0,
        "process": {
            "status": "exited",
            "running": false,
            "exit_code": 0,
            "oom_killed": false,
            "started_at": "2026-11-18T00:00:00Z",
            "finished_at": "2026-11-18T00:00:01Z"
        },
        "allocation": {
            "cpu": {"quota": launch.cpu_millis, "period": 1000},
            "memory_bytes": launch.memory_bytes,
            "pids_limit": launch.pids_limit
        },
        "configuration_fingerprint": "c".repeat(64),
        "configuration_fingerprint_version": launch.security_preset.configuration_fingerprint_version(),
        "observed_at": "2026-11-18T00:00:02Z",
        "diagnostics": []
    }))
    .unwrap();
    let mut worker = WorkerV1 {
        worker_id: worker_id.clone(),
        admission_operation_id: admission.operation_id,
        request_id: admission.decision_request.request_id,
        receipt: admission.receipt,
        launch,
        spec_hash: "d".repeat(64),
        policy_hash: "e".repeat(64),
        state: WorkerStateV1::Terminal,
        quota_held: false,
        revision: 7,
        attempt: WorkerAttemptV1 {
            attempt_id: attempt_id.clone(),
            stable_name: raw.name.clone(),
            volume_name: "fixture-volume".into(),
            container_id: Some(container_id),
            created_inspection: None,
            create_operation_id: Some(Uuid::new_v4().to_string()),
            start_operation_id: Some(Uuid::new_v4().to_string()),
            start_emitter_id: Some(Uuid::new_v4().to_string()),
        },
        observed_started_at: Some("2026-11-18T00:00:00Z".into()),
        allocation_inconsistent: false,
        last_observation: None,
        unknown_reason: None,
        cleanup_removed: Some(true),
        cleanup_error: None,
    };
    let mut central = broker_observation_data(&worker, &raw).unwrap();
    central.observed_at = "2026-11-18T00:00:03Z".into();
    worker.attempt.created_inspection = Some(central.inspection.clone());
    worker.last_observation = Some(central);

    let cleanup = WorkerMutationV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        worker_id: worker_id.clone(),
        attempt_id: attempt_id.clone(),
        expected_revision: 6,
        transition: WorkerTransitionV1::CleanupResult {
            removed: true,
            error: None,
        },
    };
    let operations = vec![SupervisionOperationV1::WorkerMutation {
        response: Some(MutationResultV1 {
            receipt: MutationReceiptV1 {
                operation_id: cleanup.operation_id.clone(),
                worker_id: Some(worker_id.clone()),
                revision: Some(7),
                input_hash: crate::control::content_hash("ai-guard:worker-mutation:v1", &cleanup)
                    .unwrap(),
                audit_seq: 42,
                audit_hash: "f".repeat(64),
            },
            worker: worker.clone(),
            disposition: None,
        }),
        request: cleanup,
    }];
    let mut event = Event::new("broker.batch.result");
    event.session_id = Some(session.to_string());
    event.data = json!({
        "version": 1,
        "worker_id": worker_id,
        "attempt_id": attempt_id,
        "observation": raw,
        "transport": null
    });
    let result_acked = OutboxEventV1::new(session, &"1".repeat(64), event)
        .unwrap()
        .acknowledged(41)
        .unwrap();
    (session, worker, operations, result_acked)
}

#[test]
fn cldb_180_refused_final_scan_projects_terminal_result_instead_of_needs_reconciliation() {
    // Symlink and hardlink remain strictly refused without following links, typed as
    // ArchiveContentRefusal("forbidden_entry_type"); clean archive passes.
    let sym_err =
        scan_workspace_archive(tar_with_symlink().as_slice(), Limits::default()).unwrap_err();
    assert_eq!(
        sym_err
            .downcast_ref::<crate::workspace::ArchiveContentRefusal>()
            .map(|r| r.0),
        Some("forbidden_entry_type"),
        "CLDB-180: symlink archive must produce typed ArchiveContentRefusal(forbidden_entry_type)"
    );
    let link_err =
        scan_workspace_archive(tar_with_hardlink().as_slice(), Limits::default()).unwrap_err();
    assert_eq!(
        link_err
            .downcast_ref::<crate::workspace::ArchiveContentRefusal>()
            .map(|r| r.0),
        Some("forbidden_entry_type"),
        "CLDB-180: hardlink archive must produce typed ArchiveContentRefusal(forbidden_entry_type)"
    );
    let clean = scan_workspace_archive(tar_clean_file().as_slice(), Limits::default()).unwrap();
    assert_eq!(clean.len(), 1);

    let (session, worker, operations, result_acked) = terminal_fixture();
    let make_scan = |data: Value| {
        let mut ev = Event::new("broker.batch.scan");
        ev.session_id = Some(session.to_string());
        ev.data = data;
        OutboxEventV1::new(session, &"1".repeat(64), ev)
            .unwrap()
            .acknowledged(43)
            .unwrap()
    };

    // Definitive content refusal recorded in broker.batch.scan must project a Terminal result
    // exposing the closed refusal code instead of returning None (NeedsReconciliation forever).
    let refused_scan = make_scan(json!({
        "version": 1,
        "worker_id": worker.worker_id,
        "helper_id": "helper-symlink-scan",
        "changed_files": 0,
        "truncated": false,
        "changes": [],
        "refused": "forbidden_entry_type"
    }));
    let completed = terminal(
        session,
        &worker,
        &operations,
        &[result_acked.clone(), refused_scan],
    )
    .expect("CLDB-180: refused final scan must project Terminal instead of NeedsReconciliation");
    assert_eq!(completed.exit_code, 0);
    assert_eq!(completed.changed_files, 0);
    assert_eq!(completed.manifest_digest, "");
    assert_eq!(completed.result_audit_seq, 41);
    assert_eq!(completed.scan_audit_seq, 43);
    assert_eq!(completed.cleanup_audit_seq, 42);
    let projected_json = serde_json::to_value(&completed).unwrap();
    assert_eq!(
        projected_json.get("scan_refused").and_then(Value::as_str),
        Some("forbidden_entry_type"),
        "CLDB-180: terminal result must expose the closed scan_refused reason"
    );

    // Negative controls: unknown refusal reason, non-zero changed_files, or stray manifest_digest
    // on a refused scan must remain rejected (None).
    for invalid_scan in [
        json!({
            "version": 1,
            "worker_id": worker.worker_id,
            "changed_files": 0,
            "refused": "not_a_closed_reason"
        }),
        json!({
            "version": 1,
            "worker_id": worker.worker_id,
            "changed_files": 2,
            "refused": "forbidden_entry_type"
        }),
        json!({
            "version": 1,
            "worker_id": worker.worker_id,
            "changed_files": 0,
            "manifest_digest": "b".repeat(64),
            "refused": "forbidden_entry_type"
        }),
        json!({
            "version": 1,
            "worker_id": worker.worker_id,
            "changed_files": 1,
            "manifest_digest": "b".repeat(64),
            "refused": true
        }),
    ] {
        let ev = make_scan(invalid_scan);
        assert!(
            terminal(session, &worker, &operations, &[result_acked.clone(), ev]).is_none(),
            "malformed refused broker.batch.scan must still be rejected"
        );
    }

    // Witness: normal non-refused scan still succeeds and omits scan_refused in JSON.
    let ok_scan = make_scan(json!({
        "version": 1,
        "worker_id": worker.worker_id,
        "changed_files": 1,
        "manifest_digest": "b".repeat(64)
    }));
    let normal = terminal(session, &worker, &operations, &[result_acked, ok_scan])
        .expect("normal scan must keep projecting Terminal");
    assert_eq!(normal.changed_files, 1);
    assert!(
        serde_json::to_value(&normal)
            .unwrap()
            .get("scan_refused")
            .is_none()
    );
}
