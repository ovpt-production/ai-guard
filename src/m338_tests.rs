//! Native Rust regression tests ported from the M338 Edition C contracts
//! (`M338-AIG-R008..R014`). Executed directly by `cargo test --lib` under both
//! default (`mysql-storage`) and SQLite-only (`--no-default-features`) profiles.

use crate::aifm::model::{MISSION_RESUME_REQUEST_V1, MissionResumeRequestV1};
use crate::aifm::persistent_workspaces::{
    derive_dashboard_return_url_from_ui_proxy_origin, resolve_worker_aifm_public_url,
    resolve_worker_return_url, workspace_volume_name, workspace_workload_name,
};
use crate::aifm::warm_pool::{
    AttemptBindingV1, CloudMissionKindV1, PodResourceAllocationV1, PodUidV1, TerminationReasonV1,
    VirginNetworkModeV1, VirginPodCandidateV1, WarmPodStateV1, WarmPoolConfigV1, WarmPoolError,
    WarmPoolManager,
};
use crate::runtime::kubernetes::RuntimeClassObservation;
use std::collections::BTreeMap;
use uuid::Uuid;

fn uid(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn sha256_stub() -> String {
    format!("sha256:{}", "a".repeat(64))
}

#[test]
fn m338_aig_r008_resume_cannot_have_expired_before_or_at_approval() {
    let base = MissionResumeRequestV1 {
        schema_version: MISSION_RESUME_REQUEST_V1.into(),
        resume_operation_id: uid(41),
        resume_attempt_id: uid(42),
        expected_generation: 3,
        expected_policy_generation: 2,
        policy_digest: sha256_stub(),
        approval_request_id: "approval-1".into(),
        approval_digest: sha256_stub(),
        approval_id: "ok-1".into(),
        approver_id: "reviewer".into(),
        approved_at: 1_800_000_000,
        checkpoint_sha256: sha256_stub(),
        checkpoint_generation: 1,
        expires_at: 1_800_000_001,
        data_workspace_id: Some(uid(7)),
    };
    base.validate(uid(20)).expect("strictly later expiry valid");

    let mut equal = base.clone();
    equal.expires_at = equal.approved_at;
    assert!(
        equal.validate(uid(20)).is_err(),
        "expires_at == approved_at must be rejected"
    );

    let mut before = base;
    before.expires_at = before.approved_at - 1;
    assert!(
        before.validate(uid(20)).is_err(),
        "expires_at < approved_at must be rejected"
    );
}

#[test]
fn m338_aig_r009_r010_r011_r012_edition_lanes_templates_and_volume_names() {
    // R009: Airgap origin never preserves a stored Cloud return URL.
    assert_eq!(
        resolve_worker_return_url(
            Some("https://ai-guard.cloud.demo.ovpt.ai/workspaces"),
            Some("https://ws-ai-guard.airgap.demo.ovpt.ai"),
        )
        .as_deref(),
        Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces")
    );
    // Same-edition explicit return URL is preserved.
    assert_eq!(
        resolve_worker_return_url(
            Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces?ws=alpha"),
            Some("https://ws-ai-guard.airgap.demo.ovpt.ai"),
        )
        .as_deref(),
        Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces?ws=alpha")
    );

    // R010: Template UI proxy origin derives dashboard return URL.
    assert_eq!(
        derive_dashboard_return_url_from_ui_proxy_origin(
            "https://{workspace}.ws-ai-guard.airgap.demo.ovpt.ai"
        )
        .as_deref(),
        Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces")
    );
    assert_eq!(
        resolve_worker_return_url(
            None,
            Some("https://{workspace}.ws-ai-guard.airgap.demo.ovpt.ai")
        )
        .as_deref(),
        Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces")
    );

    // R011: LAN .home.arpa origin never preserves a Cloud AIFM URL.
    assert_eq!(
        resolve_worker_aifm_public_url(
            Some("https://aifm.cloud.demo.ovpt.ai"),
            Some("https://ws-ai-guard.qa.k8s.home.arpa"),
        )
        .as_deref(),
        Some("https://aifm.qa.k8s.home.arpa")
    );

    // R012: Two workspace UUIDs sharing the first 8 hex digits keep distinct RFC 1123 volume names.
    let a = Uuid::parse_str("12345678-1000-4000-8000-000000000001").unwrap();
    let b = Uuid::parse_str("12345678-2000-4000-8000-000000000002").unwrap();
    assert_ne!(workspace_workload_name(a), workspace_workload_name(b));
    let vol_a = workspace_volume_name(uid(1), a);
    let vol_b = workspace_volume_name(uid(1), b);
    assert_ne!(vol_a, vol_b);
    assert!(vol_a.len() <= 63 && vol_b.len() <= 63);
}

#[test]
fn m338_aig_r013_and_r014_warm_pool_latency_persistence_and_monotonic_termination() {
    let cfg = WarmPoolConfigV1 {
        enabled: true,
        max_virgin_pods: 4,
        virgin_pod_ttl_ms: 1_000,
        target_admission_latency_ms: 1,
        ..Default::default()
    };
    let resources = PodResourceAllocationV1 {
        cpu_millicores: 500,
        memory_mib: 512,
    };
    let binding = |n: u128| AttemptBindingV1 {
        tenant_id: uid(1),
        mission_id: uid(10),
        attempt_id: uid(100 + n),
        generation: 1,
        mission_kind: CloudMissionKindV1::WorkflowRun,
        data_workspace_id: Some(uid(20)),
    };
    let pod = |n: u128| PodUidV1::new(uid(1000 + n)).unwrap();
    let candidate = |n: u128| VirginPodCandidateV1 {
        pod_uid: pod(n),
        pod_name: format!("m338-{n}"),
        namespace: "m338-local".into(),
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

    // R013: Durable reopen preserves final observed specialization latency.
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("warm-pool-latency.sqlite");
    let pool = WarmPoolManager::open_durable(&file, cfg.clone()).unwrap();
    let pod_id = pool.admit_virgin_pod(candidate(1), 10).unwrap();
    let receipt = pool
        .claim_virgin_pod_with_specializer(binding(1), 10, 10, |_| {
            std::thread::sleep(std::time::Duration::from_millis(12));
            Ok(())
        })
        .unwrap();
    assert!(!receipt.within_slo);
    let latency_before = match pool.pod_state(&pod_id).unwrap().unwrap() {
        WarmPodStateV1::Bound {
            admission_latency_ms,
            ..
        } => admission_latency_ms,
        other => panic!("expected Bound state, got {other:?}"),
    };
    assert_eq!(latency_before, receipt.admission_latency_ms);
    drop(pool);

    let reopened = WarmPoolManager::open_durable(&file, cfg.clone()).unwrap();
    let latency_after = match reopened.pod_state(&pod_id).unwrap().unwrap() {
        WarmPodStateV1::Bound {
            admission_latency_ms,
            ..
        } => admission_latency_ms,
        other => panic!("expected Bound state after reopen, got {other:?}"),
    };
    assert_eq!(latency_after, latency_before);

    // R014: Termination timestamp cannot precede binding timestamp.
    let mem_pool = WarmPoolManager::new(cfg).unwrap();
    mem_pool
        .register_cold_pod_binding(
            pod(2),
            "m338-2".into(),
            "m338-local".into(),
            Some(&RuntimeClassObservation {
                name: "gvisor".into(),
                handler: "runsc".into(),
            }),
            resources,
            binding(2),
            100,
        )
        .unwrap();
    assert_eq!(
        mem_pool.begin_pod_termination(&pod(2), TerminationReasonV1::AttemptCompleted, 99),
        Err(WarmPoolError::InvalidTimestamp)
    );
    mem_pool
        .begin_pod_termination(&pod(2), TerminationReasonV1::AttemptCompleted, 100)
        .expect("termination at binding instant succeeds");
}
