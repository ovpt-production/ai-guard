//! Native Rust regression tests for M338 Editions E & F findings
//! (`M338-AIG-E-METRAGE-001..010`, `M338-AIG-F-METRAGE-001..010`, and
//! `PARTIEL` C+D edge-case hardening). Executed directly by `cargo test --lib`
//! under both default (`mysql-storage`) and SQLite-only (`--no-default-features`).

use crate::adapters::{AdapterContext, normalize_stdout_record};
use crate::aifm::AifmAllowedImageV1;
use crate::aifm::auth::{AifmMachineCredentialConfig, AifmMachineRole};
use crate::aifm::model::{MISSION_RESUME_REQUEST_V1, MissionResumeRequestV1};
use crate::aifm::service::{AifmService, AifmServiceRuntimeOptions, SystemClock};
use crate::aifm::warm_pool::{
    AttemptBindingV1, CloudMissionKindV1, PodResourceAllocationV1, PodUidV1, TerminationReasonV1,
    VirginNetworkModeV1, VirginPodCandidateV1, WarmPodStateV1, WarmPoolConfigV1, WarmPoolError,
    WarmPoolManager,
};
use crate::broker::cold_terminal::corroborates_terminal_sample;
use crate::control::{
    NetworkV1, RestartPolicyV1, RuntimeInspectionV1, RuntimeKindV1, RuntimeObservationV1,
    RuntimeStatusV1, SecurityPresetV1,
};
use crate::m338d_tests::{CountingBackend, uid};
use crate::persistent_session::store::PersistentSessionStore;
use crate::persistent_session::{
    PERSISTENT_SESSION_SCHEMA_V1, PersistentSessionError, PersistentSessionQuotaV1,
    PersistentSessionRecordV1, PersistentSessionStateV1,
};
use crate::policy::Policy;
use crate::redaction::Redactor;
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};

fn sha256_stub() -> String {
    format!("sha256:{}", "a".repeat(64))
}

#[test]
fn m338ef_f009_and_f010_warm_pool_latency_failure_preserves_accounting_and_monotonic_confirm() {
    let cfg = WarmPoolConfigV1 {
        enabled: true,
        max_virgin_pods: 4,
        virgin_pod_ttl_ms: 10_000,
        target_admission_latency_ms: 2,
        ..Default::default()
    };
    let resources = PodResourceAllocationV1 {
        cpu_millicores: 250,
        memory_mib: 512,
    };
    let make_candidate = |n: u128| VirginPodCandidateV1 {
        pod_uid: PodUidV1::new(uid(5000 + n)).unwrap(),
        pod_name: format!("ef-pool-{n}"),
        namespace: "ef-local".into(),
        image_ref: format!("demo/worker@{}", sha256_stub()),
        runtime_class_name: "gvisor".into(),
        runtime_class_handler: "runsc".into(),
        runtime_class_deleting: false,
        read_only_root_filesystem: true,
        allow_privilege_escalation: false,
        run_as_non_root: true,
        network_mode: VirginNetworkModeV1::None,
        mounted_volumes: vec![],
        env_vars: BTreeMap::new(),
        secret_refs: vec![],
        labels: BTreeMap::new(),
        annotations: BTreeMap::new(),
        resources,
    };
    let make_binding = |n: u128| AttemptBindingV1 {
        tenant_id: uid(1),
        mission_id: uid(10 + n),
        attempt_id: uid(100 + n),
        generation: 1,
        mission_kind: CloudMissionKindV1::WorkflowRun,
        data_workspace_id: Some(uid(20)),
    };

    // F-METRAGE-009 (Top 20 P12): a latency metric update failure after successful
    // specialization must keep in-memory state and quota synchronized with SQLite.
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("f009-warm-pool.sqlite");
    let pool = WarmPoolManager::open_durable(&db_path, cfg).unwrap();
    let pod1 = pool.admit_virgin_pod(make_candidate(1), 50).unwrap();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER stop_latency_update
             BEFORE UPDATE OF admission_latency_ms ON cloud_pod_bindings_v1
             BEGIN SELECT RAISE(ABORT, 'latency update failed'); END;",
        )
        .unwrap();
    }

    let mut callback_runs = 0;
    let err = pool.claim_virgin_pod_with_specializer(make_binding(1), 100, 100, |_| {
        callback_runs += 1;
        Ok(())
    });
    assert!(matches!(err, Err(WarmPoolError::DurableStoreFailure(_))));
    assert_eq!(callback_runs, 1);
    assert_eq!(pool.virgin_pool_len().unwrap(), 0);
    assert!(matches!(
        pool.pod_state(&pod1).unwrap(),
        Some(WarmPodStateV1::Bound { .. })
    ));
    let snap = pool.status_snapshot(uid(1)).unwrap();
    assert_eq!(snap.tenant_quota_usage.active_workers, 1);

    // F-METRAGE-010: confirmation preceding begin_pod_termination must be rejected
    // without releasing quota; confirmation at or after termination succeeds.
    pool.begin_pod_termination(&pod1, TerminationReasonV1::AttemptCompleted, 200)
        .unwrap();
    assert_eq!(
        pool.confirm_pod_destroyed(&pod1, 199),
        Err(WarmPoolError::InvalidTimestamp)
    );
    assert_eq!(
        pool.status_snapshot(uid(1))
            .unwrap()
            .tenant_quota_usage
            .active_workers,
        1
    );
    pool.confirm_pod_destroyed(&pod1, 200).unwrap();
    assert_eq!(
        pool.status_snapshot(uid(1))
            .unwrap()
            .tenant_quota_usage
            .active_workers,
        0
    );
}

#[test]
fn m338ef_e007_and_e008_persistent_session_exec_state_and_idempotent_completion() {
    let dir = tempfile::tempdir().unwrap();
    let store = PersistentSessionStore::open(dir.path()).unwrap();
    let sid = uid(701);
    let rec = PersistentSessionRecordV1 {
        schema_version: PERSISTENT_SESSION_SCHEMA_V1.into(),
        session_id: sid,
        tenant_id: "tenant-ef".into(),
        owner_principal_id: "alice".into(),
        mission_id: None,
        image_ref: "agentsandbox-worker:local".into(),
        container_name: "ps-ef-701".into(),
        workspace_volume: "ps-vol-ef-701".into(),
        state: PersistentSessionStateV1::Running,
        hardening: Default::default(),
        egress: Default::default(),
        created_at_ms: 1_000,
        last_activity_at_ms: 1_000,
        expires_at_ms: 1_000_000,
        idle_timeout_secs: 60,
        exec_count: 0,
        checkpoint_count: 0,
        termination_reason: None,
        terminated_at_ms: None,
    };
    store
        .reserve_and_insert(&rec, PersistentSessionQuotaV1::default())
        .unwrap();

    // E-METRAGE-008: identical exec_completed replay is idempotent (1 row),
    // divergent receipt for the same seq fails without adding rows.
    let seq = store
        .record_exec_requested("tenant-ef", sid, "alice", "report", "/workspace", 4_000)
        .unwrap();
    assert_eq!(seq, 1);
    store
        .record_exec_completed("tenant-ef", sid, "alice", seq, "report", 0, 25, 4_025)
        .unwrap();
    store
        .record_exec_completed("tenant-ef", sid, "alice", seq, "report", 0, 25, 4_025)
        .unwrap();
    let divergent =
        store.record_exec_completed("tenant-ef", sid, "alice", seq, "report", 1, 25, 4_025);
    assert!(divergent.is_err());

    let audit = store.list_audit_events_for_tenant("tenant-ef").unwrap();
    assert_eq!(
        audit
            .iter()
            .filter(|e| e.event_kind == "exec_completed")
            .count(),
        1
    );
    assert_eq!(
        store
            .get_session_for_tenant("tenant-ef", sid)
            .unwrap()
            .unwrap()
            .exec_count,
        1
    );

    // E-METRAGE-007: once terminated, record_exec_requested refuses to advance exec_count.
    store
        .mark_terminated(
            "tenant-ef",
            sid,
            PersistentSessionStateV1::Stopped,
            "user_stop",
            "alice",
            5_000,
        )
        .unwrap();
    let late =
        store.record_exec_requested("tenant-ef", sid, "alice", "report", "/workspace", 5_001);
    assert!(matches!(
        late,
        Err(PersistentSessionError::InvalidState {
            from: "stopped",
            operation: "exec"
        })
    ));
    assert_eq!(
        store
            .get_session_for_tenant("tenant-ef", sid)
            .unwrap()
            .unwrap()
            .exec_count,
        1
    );
}

#[test]
fn m338ef_e009_corroborates_terminal_sample_tolerates_observer_behind_runtime_clock() {
    let digest = "b".repeat(64);
    let acknowledged = RuntimeObservationV1 {
        inspection: RuntimeInspectionV1 {
            authority_id: "demo-runtime".into(),
            runtime_kind: RuntimeKindV1::Docker,
            container_id: digest.clone(),
            stable_name: "w-e009".into(),
            volume_name: "v-e009".into(),
            image_id: format!("sha256:{digest}"),
            spec_hash: digest.clone(),
            cpu_millis: 1000,
            memory_bytes: 268_435_456,
            pids_limit: 128,
            network: NetworkV1::None,
            security_preset: SecurityPresetV1::FixedSandboxV2,
            restart_policy: RestartPolicyV1::No,
        },
        observed_at: "2027-01-01T00:00:00Z".into(),
        status: RuntimeStatusV1::Exited,
        running: Some(false),
        started_at: Some("2027-01-01T00:00:00Z".into()),
        finished_at: Some("2027-01-01T00:00:01.000000001Z".into()),
        exit_code: Some(0),
        oom_killed: Some(false),
        restart_count: Some(0),
    };
    let mut later = acknowledged.clone();
    later.observed_at = "2027-01-01T00:00:03Z".into();
    assert!(corroborates_terminal_sample(Some(&acknowledged), &later));

    let mut earlier = acknowledged.clone();
    earlier.observed_at = "2026-12-31T23:59:59Z".into();
    assert!(!corroborates_terminal_sample(Some(&acknowledged), &earlier));
}

#[test]
fn m338ef_f004_claude_omission_notice_stays_within_12kib_data_budget() {
    let mut blocks: Vec<_> = (0..31)
        .map(|i| json!({"type": "text", "text": format!("msg-{i}")}))
        .collect();
    blocks.push(json!({"type": "text", "text": "a".repeat(8190)}));
    blocks.push(json!({"type": "text", "text": "fin"}));
    let line = json!({
        "type": "assistant",
        "message": {
            "id": "m".repeat(4000),
            "content": blocks,
        }
    })
    .to_string();
    let ctx = AdapterContext {
        session_id: "s-1".into(),
        project_id: "p-1".into(),
        sandbox_id: "sb-1".into(),
        agent_id: "a-1".into(),
        correlation_id: "c-1".into(),
        trace_id: "t-1".into(),
    };
    let out = normalize_stdout_record("claude", &line, &ctx, &Redactor::new(vec![]));
    assert_eq!(out.events.len(), 32);
    let last_data = &out.events[31]["data"];
    assert_eq!(last_data["omitted_events"], 1);
    assert_eq!(last_data["adapter_payload_truncated"], true);
    assert!(last_data.to_string().len() <= 12 * 1024);
}

#[test]
fn m338ef_f007_and_f008_dashboard_refresh_rotates_per_scope_and_reaches_101st_active() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    let state_dir = root.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let tok_path = root.join("read.tok");
    std::fs::write(&tok_path, "m338ef-token-0000000000000000000001").unwrap();
    std::fs::set_permissions(&tok_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let (inst, tenant) = (uid(81), uid(82));
    let policy_bytes = serde_json::to_vec(&Policy::default_aifm()).unwrap();
    let policy: Policy = serde_json::from_slice(&policy_bytes).unwrap();
    let opts = AifmServiceRuntimeOptions {
        tenant_id: tenant,
        installation_id: inst,
        max_active_missions: 200,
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
            image_digest: sha256_stub(),
            image_ref: format!("demo:v1@{}", sha256_stub()),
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
    for i in 1..=101_u128 {
        svc.m338d_store_for_test().m338d_insert_mission_op_for_test(
            uid(9000 + i),
            inst,
            tenant,
            i as i64,
            true,
        );
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async {
        let mut last_active_count = 0;
        let mut last_items_len = 0;
        for _ in 0..8 {
            let view = svc
                .list_ephemeral_sandboxes_for_human_scoped(tenant, None)
                .await
                .unwrap();
            last_active_count = view.active_count;
            last_items_len = view.items.len();
        }
        assert_eq!(last_items_len, 100);
        assert_eq!(last_active_count, 101);
        let unique: HashSet<String> = visits.lock().unwrap().iter().cloned().collect();
        assert_eq!(unique.len(), 101);
    });
}

#[test]
fn m338ef_r008_resume_request_rejects_non_positive_or_inverted_bounds() {
    let mut req = MissionResumeRequestV1 {
        schema_version: MISSION_RESUME_REQUEST_V1.into(),
        resume_operation_id: uid(410),
        resume_attempt_id: uid(420),
        expected_generation: 3,
        expected_policy_generation: 2,
        policy_digest: sha256_stub(),
        approval_request_id: "approval-r008".into(),
        approval_digest: sha256_stub(),
        approval_id: "ok-r008".into(),
        approver_id: "reviewer".into(),
        approved_at: 1_800_000_000,
        checkpoint_sha256: sha256_stub(),
        checkpoint_generation: 1,
        expires_at: 1_800_000_000,
        data_workspace_id: Some(uid(7)),
    };
    assert!(req.validate(uid(200)).is_err());
    req.expires_at = req.approved_at - 1;
    assert!(req.validate(uid(200)).is_err());
    req.expires_at = req.approved_at + 1;
    assert!(req.validate(uid(200)).is_ok());
}

#[test]
fn m338g_003_workspace_workload_name_preserves_full_uuid_within_dns_limit() {
    let a = uuid::Uuid::parse_str("12345678-1000-4000-8000-000000000001").unwrap();
    let b = uuid::Uuid::parse_str("12345678-1000-4100-8000-000000000002").unwrap();
    let wa = crate::aifm::workspace_workload_name(a);
    let wb = crate::aifm::workspace_workload_name(b);
    assert_ne!(wa, wb);
    assert!(format!("{wa}-netpol").len() <= 63);
    assert!(format!("{wa}-hmac").len() <= 63);
}

#[test]
fn m338g_005_short_idle_sleep_60s_advances_activity_at_29s_and_keeps_two_thirds_guarantee() {
    use crate::aifm::persistent_workspaces::VerifiedUiProxySessionV1;
    use crate::aifm::store::AifmStore;

    let (inst, tenant, ws) = (uid(11), uid(12), uid(13));
    let policy_json = serde_json::to_string(&Policy::default_aifm()).unwrap();
    let store = AifmStore::open_in_memory_for_test(
        inst,
        tenant,
        &policy_json,
        &"a".repeat(64),
        100,
        Redactor::new(vec![]),
    )
    .unwrap();
    store.m338d_insert_running_workspace_for_test(ws, inst, tenant, 1, 100, 60);
    let session = VerifiedUiProxySessionV1 {
        session_id: uid(91),
        workspace_id: ws,
        installation_id: inst,
        tenant_id: tenant,
        owner_principal_id: "owner-g".into(),
        owner_display_name: "Owner G".into(),
        generation: 1,
        internal_ui_endpoint: "http://127.0.0.1:8080".into(),
        proxy_hmac_key: vec![0; 32],
        expires_at: 1000,
        data_workspace_id: None,
        data_workspace_slug: None,
    };
    // 60 / 3 = 20s throttle: signal at 129 (+29s) MUST advance last_active_at to 129.
    store
        .touch_persistent_workspace_activity(&session, 129)
        .unwrap();
    assert_eq!(store.m338d_workspace_last_active_at_for_test(ws), 129);
}

#[test]
fn m338g_006_007_008_009_journal_filters_and_wire_invisibility() {
    use crate::api::human::m338d_parse_and_filter_events;
    use crate::identity::{HumanEventItemV1, HumanEventMetadataV1, ResourceKindV1, ResourceRefV1};
    use crate::model::Outcome;

    let make = |id: &str,
                received_at: &str,
                resource_id: &str,
                label: Option<&str>,
                trace: Option<&str>,
                reason: Option<&str>,
                host: Option<&str>| HumanEventItemV1 {
        metadata: HumanEventMetadataV1 {
            id: id.into(),
            timestamp: "2027-01-02T00:00:00Z".into(),
            received_at: received_at.into(),
            kind: "edition".into(),
            source: "bureau".into(),
            provenance: "observed".into(),
            coverage: "native".into(),
            resource: ResourceRefV1 {
                kind: ResourceKindV1::Session,
                resource_id: resource_id.into(),
            },
            actor_display_name: Some("Bureau Nord".into()),
            resource_display_name: label.map(str::to_owned),
            data_workspace_id: None,
            data_workspace_slug: None,
            decision: Some(Outcome::Allow),
            trace_id: trace.map(str::to_owned),
            reason: reason.map(str::to_owned),
            host: host.map(str::to_owned),
        },
        content: None,
    };

    let row_ok = make(
        "note-42",
        "2027-01-02T00:00:00Z",
        "dossier-42",
        Some("Équipe-RD"),
        Some("trace-42"),
        Some("publication-reportée"),
        Some("bureau-nord.invalid"),
    );
    let row_res_collision = make(
        "note-43",
        "unknown",
        "trace-42",
        None,
        Some("trace-43"),
        None,
        None,
    );
    let rows = vec![row_ok.clone(), row_res_collision];

    // G-AIG-006: trace filter excludes rows matching only resource_id.
    assert_eq!(
        m338d_parse_and_filter_events("trace=trace-42", rows.clone()).unwrap(),
        vec!["note-42"]
    );
    // G-AIG-007: closed interval excludes unreadable received_at.
    assert_eq!(
        m338d_parse_and_filter_events(
            "from_ts=2027-01-01T00:00:00Z&to_ts=2027-01-03T00:00:00Z",
            rows.clone()
        )
        .unwrap(),
        vec!["note-42"]
    );
    // G-AIG-008: NFD query matches NFC label identically.
    assert_eq!(
        m338d_parse_and_filter_events("q=e%CC%81quipe-rd", rows.clone()).unwrap(),
        vec!["note-42"]
    );
    // G-AIG-009: metadata search matches projected reason & host while keeping wire JSON unchanged.
    assert_eq!(
        m338d_parse_and_filter_events("q=publication-report%C3%A9e", rows.clone()).unwrap(),
        vec!["note-42"]
    );
    assert_eq!(
        m338d_parse_and_filter_events("q=bureau-nord.invalid", rows).unwrap(),
        vec!["note-42"]
    );
    let wire = serde_json::to_value(&row_ok.metadata).unwrap();
    assert!(wire.get("reason").is_none());
    assert!(wire.get("host").is_none());
    assert!(wire.get("trace_id").is_none());
}
