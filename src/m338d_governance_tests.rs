//! Native Rust regression tests ported from the M338 Edition D contracts
//! (`M338-AIG-RD012` awaiting-approval dashboard retention, `M338-AIG-RD015..RD022`).
//! Companion module to `m338d_tests` executed directly by `cargo test --lib` under
//! both default (`mysql-storage`) and SQLite-only (`--no-default-features`) profiles.

use crate::api::human::enterprise_governance::m338d_merge_discovered_models;
use crate::api::human::m338d_parse_and_filter_events;
use crate::audit::worker_transition::m338d_apply_worker_transition;
use crate::control::{
    DecisionPhaseV1, DecisionReceiptV1, LaunchSpecV1, NetworkV1, RestartPolicyV1,
    RuntimeInspectionV1, RuntimeKindV1, RuntimeObservationV1, RuntimeStatusV1, SecurityPresetV1,
    WorkerAttemptV1, WorkerMutationV1, WorkerStateV1, WorkerTransitionV1, WorkerV1,
};
use crate::identity::{HumanEventItemV1, HumanEventMetadataV1, ResourceKindV1, ResourceRefV1};
use crate::m338d_tests::{CountingBackend, uid};
use crate::model::{CommandSpec, Outcome};
use crate::persistent_session::pagination::{
    PersistentSessionPageRequestV2, pack_persistent_session_page_v2,
};
use crate::persistent_session::store::PersistentSessionStore;
use crate::persistent_session::{
    PERSISTENT_SESSION_SCHEMA_V1, PersistentSessionQuotaV1, PersistentSessionRecordV1,
    PersistentSessionStateV1,
};
use crate::policy::Policy;
use crate::redaction::Redactor;
use serde_json::json;

fn sample_inspection(digest: &str) -> RuntimeInspectionV1 {
    RuntimeInspectionV1 {
        authority_id: "demo-runtime".into(),
        runtime_kind: RuntimeKindV1::Docker,
        container_id: digest.into(),
        stable_name: "w-11".into(),
        volume_name: "v-11".into(),
        image_id: format!("sha256:{digest}"),
        spec_hash: digest.into(),
        cpu_millis: 1000,
        memory_bytes: 268_435_456,
        pids_limit: 128,
        network: NetworkV1::None,
        security_preset: SecurityPresetV1::FixedSandboxV2,
        restart_policy: RestartPolicyV1::No,
    }
}

#[test]
fn m338d_rd015_confirmed_cleanup_cannot_be_erased_by_failed_followup() {
    let d = "a".repeat(64);
    let mut worker = WorkerV1 {
        worker_id: uid(11).to_string(),
        admission_operation_id: uid(1011).to_string(),
        request_id: uid(2011).to_string(),
        receipt: DecisionReceiptV1 {
            version: 1,
            request_id: uid(2011).to_string(),
            request_hash: d.clone(),
            phase: DecisionPhaseV1::Initial,
            audit_seq: 1,
            audit_hash: d.clone(),
        },
        launch: LaunchSpecV1 {
            conversation: None,
            version: 1,
            session_id: uid(3011).to_string(),
            command: CommandSpec {
                argv: vec!["sample".into()],
                cwd: "workspace".into(),
            },
            profile: "demo".into(),
            runtime_kind: RuntimeKindV1::Docker,
            authority_id: "demo-runtime".into(),
            image_ref: "sample:r1".into(),
            image_id: format!("sha256:{d}"),
            network: NetworkV1::None,
            cpu_millis: 1000,
            memory_bytes: 268_435_456,
            pids_limit: 128,
            timeout_seconds: 3600,
            security_preset: SecurityPresetV1::FixedSandboxV2,
            restart_policy: RestartPolicyV1::No,
            workspace_manifest_digest: d.clone(),
            workspace_import_policy_version: 1,
            provider: "sample".into(),
            capture_output: false,
            credential_binding_id: None,
            credential_names: vec![],
            provider_resolution: None,
            egress: None,
        },
        spec_hash: d.clone(),
        policy_hash: d.clone(),
        state: WorkerStateV1::Terminal,
        quota_held: false,
        revision: 6,
        attempt: WorkerAttemptV1 {
            attempt_id: uid(4011).to_string(),
            stable_name: "w-11".into(),
            volume_name: "v-11".into(),
            container_id: Some(d.clone()),
            created_inspection: Some(sample_inspection(&d)),
            create_operation_id: Some(uid(5011).to_string()),
            start_operation_id: Some(uid(6011).to_string()),
            start_emitter_id: Some(uid(7011).to_string()),
        },
        observed_started_at: Some("2027-01-01T00:00:00.000000000Z".into()),
        allocation_inconsistent: false,
        last_observation: Some(RuntimeObservationV1 {
            inspection: sample_inspection(&d),
            observed_at: "2027-01-01T00:00:02Z".into(),
            status: RuntimeStatusV1::Exited,
            running: Some(false),
            started_at: Some("2027-01-01T00:00:00Z".into()),
            finished_at: Some("2027-01-01T00:00:01Z".into()),
            exit_code: Some(0),
            oom_killed: Some(false),
            restart_count: Some(0),
        }),
        unknown_reason: None,
        cleanup_removed: Some(true),
        cleanup_error: None,
    };
    let followup = WorkerMutationV1 {
        operation_id: uid(9011).to_string(),
        version: 1,
        worker_id: worker.worker_id.clone(),
        attempt_id: worker.attempt.attempt_id.clone(),
        expected_revision: worker.revision,
        transition: WorkerTransitionV1::CleanupResult {
            removed: false,
            error: Some("unavailable".into()),
        },
    };
    assert!(m338d_apply_worker_transition(&mut worker, &followup).is_err());
    assert_eq!(worker.cleanup_removed, Some(true));
}

#[test]
fn m338d_rd016_rd017_rd018_journal_filters_and_period_validation() {
    let make = |id: &str, resource_id: &str, slug: &str, trace: &str| HumanEventItemV1 {
        metadata: HumanEventMetadataV1 {
            id: id.into(),
            timestamp: "2027-01-01T10:00:00Z".into(),
            received_at: "2027-01-01T10:00:00Z".into(),
            kind: "activity.reported".into(),
            source: "day.report".into(),
            provenance: "observed".into(),
            coverage: "native".into(),
            resource: ResourceRefV1 {
                kind: ResourceKindV1::Session,
                resource_id: resource_id.into(),
            },
            actor_display_name: None,
            resource_display_name: None,
            data_workspace_id: None,
            data_workspace_slug: Some(slug.into()),
            decision: Some(Outcome::Allow),
            trace_id: Some(trace.into()),
            reason: None,
            host: None,
        },
        content: None,
    };
    let rows = vec![
        make("ev-1", "sess-1", "acde", "trace-42"),
        make(
            "ev-2",
            "aeddacde-3f47-4f69-be51-69e201ae9e33",
            "batch-12",
            "trace-99",
        ),
    ];
    // RD016: trace filter matches metadata.trace_id in metadata view.
    assert_eq!(
        m338d_parse_and_filter_events("trace=trace-42", rows.clone()).unwrap(),
        vec!["ev-1"]
    );
    // RD017: workspace filter never matches unrelated session resource_id.
    assert_eq!(
        m338d_parse_and_filter_events("ws=acde", rows.clone()).unwrap(),
        vec!["ev-1"]
    );
    // RD018: inverted period rejected, equal boundaries accepted.
    assert!(
        m338d_parse_and_filter_events(
            "from_ts=2027-01-02T00:00:00Z&to_ts=2027-01-01T23:59:59Z",
            rows.clone()
        )
        .is_err()
    );
    assert_eq!(
        m338d_parse_and_filter_events(
            "from_ts=2027-01-01T10:00:00Z&to_ts=2027-01-01T10:00:00Z",
            rows
        )
        .unwrap()
        .len(),
        2
    );
}

#[test]
fn m338d_rd019_rd020_rd021_enterprise_models_dedup_case_and_inactive_status() {
    // RD019: case variant of builtin default replaces instead of duplicating default.
    let (rows, _, _) = m338d_merge_discovered_models(
        &json!({"data": [{"id": "ASTRA-6.3", "name": "Live"}]}),
        "astra-6.3",
    );
    let defaults: Vec<_> = rows.iter().filter(|r| r.2).collect();
    assert_eq!(defaults.len(), 1);

    // RD020: 128 duplicate entries do not consume discovery budget for distinct second model.
    let mut dupes = vec![json!({"id": "gpt-6-luna"}); 128];
    dupes.push(json!({"id": "gemini-3.5-flash-lite"}));
    let (rows, total, truncated) =
        m338d_merge_discovered_models(&json!({"models": dupes}), "astra-6.3");
    assert_eq!(total, 2);
    assert!(!truncated);
    assert!(rows.iter().any(|r| r.0 == "gemini-3.5-flash-lite"));

    // RD021: explicitly inactive model is never advertised as active.
    let (rows, _, _) = m338d_merge_discovered_models(
        &json!({"models": [{"id": "llm-paused", "status": "inactive"}]}),
        "astra-6.3",
    );
    let paused = rows.iter().find(|r| r.0 == "llm-paused").unwrap();
    assert_ne!(paused.1, "active");
}

#[test]
fn m338d_rd022_persistent_session_multiline_reason_preserved_and_ctrl_sanitized() {
    let dir = tempfile::tempdir().unwrap();
    let store = PersistentSessionStore::open(dir.path()).unwrap();
    let sid = uid(55);
    let rec = PersistentSessionRecordV1 {
        schema_version: PERSISTENT_SESSION_SCHEMA_V1.into(),
        session_id: sid,
        tenant_id: "demo".into(),
        owner_principal_id: "owner-1".into(),
        mission_id: None,
        image_ref: "local:v1".into(),
        container_name: "ws-55".into(),
        workspace_volume: "vol-55".into(),
        state: PersistentSessionStateV1::Running,
        hardening: Default::default(),
        egress: Default::default(),
        created_at_ms: 1000,
        last_activity_at_ms: 1200,
        expires_at_ms: 9000,
        idle_timeout_secs: 600,
        exec_count: 0,
        checkpoint_count: 0,
        termination_reason: None,
        terminated_at_ms: None,
    };
    store
        .reserve_and_insert(&rec, PersistentSessionQuotaV1::default())
        .unwrap();
    store
        .mark_terminated(
            "demo",
            sid,
            PersistentSessionStateV1::Stopped,
            "pause demandée\npar\u{0007} équipe",
            "actor",
            2000,
        )
        .unwrap();
    let snapshot = store
        .list_sessions_page_for_tenant(
            "demo",
            &PersistentSessionPageRequestV2 {
                owner_filter: None,
                active_after: None,
                active_limit: 10,
                history_after: None,
                history_limit: 10,
            },
        )
        .unwrap();
    let (page, _wire) = pack_persistent_session_page_v2(
        snapshot,
        8192,
        8,
        |_, _| Ok("a".into()),
        |_, _| Ok("h".into()),
    )
    .unwrap();
    assert_eq!(
        page.history.items[0].termination_reason.as_deref(),
        Some("pause demandée\npar équipe")
    );
}

#[test]
fn m338d_rd012_awaiting_approval_mission_survives_100_newer_terminal_missions() {
    use crate::aifm::AifmAllowedImageV1;
    use crate::aifm::auth::{AifmMachineCredentialConfig, AifmMachineRole};
    use crate::aifm::model::MissionOperationStateV1;
    use crate::aifm::service::{AifmService, AifmServiceRuntimeOptions, SystemClock};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    let state_dir = root.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let tok_path = root.join("read.tok");
    std::fs::write(&tok_path, "m338d-rd012-token-00000000000000000001").unwrap();
    std::fs::set_permissions(&tok_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let (inst, tenant) = (uid(81), uid(82));
    let policy_bytes = serde_json::to_vec(&Policy::default_aifm()).unwrap();
    let policy: Policy = serde_json::from_slice(&policy_bytes).unwrap();
    let opts = AifmServiceRuntimeOptions {
        tenant_id: tenant,
        installation_id: inst,
        max_active_missions: 32,
        policy_freshness_window_seconds: 30,
        watched_policy_file: None,
        worker_service_account: "unleash-worker".into(),
        workload_issuer: "https://kubernetes.default.svc".into(),
        projected_token_audience: "ai-guard".into(),
        projected_token_expiration_seconds: 600,
        gvisor_runtime_class_name: Some("gvisor".into()),
        gvisor_runtime_class_handler: Some("runsc".into()),
        worker_mtls_secret_name: None,
        allowed_images: vec![AifmAllowedImageV1 {
            image_digest: format!("sha256:{}", "a".repeat(64)),
            image_ref: format!("demo:v1@sha256:{}", "a".repeat(64)),
        }],
    };
    let cred = AifmMachineCredentialConfig {
        credential_id: "reader".into(),
        principal_id: uid(83),
        tenant_id: tenant,
        installation_id: inst,
        role: AifmMachineRole::Read,
        token_file: tok_path,
        mtls_allowed_identities: vec![],
    };
    let visits = Arc::new(Mutex::new(Vec::new()));
    let (svc, _, _) = AifmService::new_with_allowed_tenants(
        &state_dir,
        opts,
        &[],
        &[cred],
        policy,
        &policy_bytes,
        Arc::new(CountingBackend(Arc::clone(&visits))),
        Arc::new(SystemClock),
        &Redactor::new(vec![]),
    )
    .unwrap();
    let suspended_op = uid(3001);
    let store = svc.m338d_store_for_test();
    store.m338d_insert_mission_op_for_test(suspended_op, inst, tenant, 1, true);
    store.m338d_mark_suspended_for_approval_for_test(suspended_op);
    for i in 2..=101_u128 {
        store.m338d_insert_mission_op_for_test(uid(3000 + i), inst, tenant, i as i64, false);
    }
    let rows = store
        .list_mission_operations_for_human_dashboard(inst, tenant, None, 100)
        .unwrap();
    assert_eq!(rows.len(), 100);
    assert!(rows.iter().any(|r| {
        r.operation_id == suspended_op
            && !r.quota_held
            && !r.terminal
            && r.state == MissionOperationStateV1::SuspendedForApproval
    }));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let page = rt.block_on(async {
        svc.list_ephemeral_sandboxes_for_human_scoped(tenant, None)
            .await
            .unwrap()
    });
    assert_eq!(page.items.len(), 100);
    assert_eq!(page.awaiting_approval_count, 1);
    assert!(page.items.iter().any(|item| {
        item.operation_id == suspended_op && item.display_status == "AWAITING_APPROVAL"
    }));
}
