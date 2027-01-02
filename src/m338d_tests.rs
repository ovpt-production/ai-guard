//! Native Rust regression tests ported from the M338 Edition D contracts
//! (`M338-AIG-RD001..RD013`). Companion governance/history tests live in
//! `m338d_governance_tests`. Executed directly by `cargo test --lib` under both
//! default (`mysql-storage`) and SQLite-only (`--no-default-features`) profiles.

use crate::adapters::{
    AdapterContext, RecordDisposition, normalize_stdout_record, parse_redacted_capture,
};
use crate::aifm::persistent_workspaces::VerifiedUiProxySessionV1;
use crate::aifm::store::AifmStore;
use crate::api::ai_assistant::{AiAssistantClient, AiAssistantConfig};
use crate::api::human::policy_tools::m338d_build_worker_images;
use crate::build_identity::resolve_product_version_from;
use crate::jev::JevTrust;
use crate::model::Event;
use crate::policy::Policy;
use crate::provider_activity::collector::{
    ActivityChannel, ActivityClient, ActivityCollector, ActivityContext, ActivityLimits, Admission,
};
use crate::provider_activity::hooks::HookPumpOutcome;
use crate::provider_activity::spool::ActivitySpool;
use crate::provider_activity::stdout::{pump, stdout_tap};
use crate::redaction::Redactor;
use serde_json::json;
use std::fs::File;
use tempfile::NamedTempFile;
use uuid::Uuid;

pub(crate) fn uid(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn adapter_ctx() -> AdapterContext {
    AdapterContext {
        session_id: "s".into(),
        project_id: "p".into(),
        sandbox_id: "b".into(),
        agent_id: "a".into(),
        correlation_id: "c".into(),
        trace_id: "t".into(),
    }
}

fn collector_ctx(client: ActivityClient) -> ActivityContext {
    let session = uid(123_456);
    ActivityContext {
        session,
        session_id: Some(session.to_string()),
        project_id: Some("demo".into()),
        sandbox_id: Some("box".into()),
        agent_id: Some("agent".into()),
        correlation_id: Some("corr".into()),
        trace_id: Some("trace".into()),
        worker_id: Some("worker".into()),
        attempt_id: Some("attempt".into()),
        client,
        interactive: false,
        client_version_label: Some("test".into()),
    }
}

fn ack_all(collector: &ActivityCollector) {
    if let Some(last) = collector.pending(10_000, usize::MAX).last() {
        collector.mark_delivered(last.seq).unwrap();
    }
}

#[test]
fn m338d_rd001_spool_failed_mark_delivered_retry_fails_without_progress() {
    let disk = NamedTempFile::new().unwrap();
    let mut spool = ActivitySpool::fixture_for_test(disk.reopen().unwrap(), uid(1));
    spool
        .append(vec![Event::new("activity.observation")])
        .unwrap();
    spool.replace_file_for_test(File::open(disk.path()).unwrap());
    assert!(spool.mark_delivered(1).is_err());
    assert!(spool.failed());
    assert_eq!(spool.delivered_through(), 0);
    assert!(
        spool.mark_delivered(1).is_err(),
        "RD001: retry on failed spool must remain Err while delivered_through == 0"
    );
}

#[test]
fn m338d_rd002_claude_33_blocks_sets_truncation_and_incomplete_summary() {
    for count in [32_usize, 33] {
        let spool = ActivitySpool::fixture_for_test(tempfile::tempfile().unwrap(), uid(123_456));
        let collector = ActivityCollector::new(
            spool,
            collector_ctx(ActivityClient::ClaudeCode),
            Redactor::new(vec![]),
            ActivityLimits::default(),
        )
        .unwrap();
        assert_eq!(
            collector.channel_state(ActivityChannel::Stdout, "opened", None),
            Admission::Recorded
        );
        ack_all(&collector);
        assert_eq!(
            collector.channel_state(ActivityChannel::Hook, "attached", None),
            Admission::Recorded
        );
        ack_all(&collector);
        assert_eq!(
            collector.channel_state(ActivityChannel::Hook, "closed", None),
            Admission::Recorded
        );
        ack_all(&collector);
        collector
            .confirm_hook_drain(&HookPumpOutcome::default())
            .unwrap();

        let blocks: Vec<_> = (0..count)
            .map(|i| json!({"type": "text", "text": format!("part {i}")}))
            .collect();
        let line = json!({"type": "assistant", "message": {"id": "m", "content": blocks}});
        assert_eq!(
            collector.stdout_line(line.to_string().as_bytes()),
            Admission::Recorded
        );
        let pending = collector.pending(100, usize::MAX);
        ack_all(&collector);
        collector.channel_state(ActivityChannel::Stdout, "closed", None);
        ack_all(&collector);
        let summary = collector.finish().unwrap();
        if count == 32 {
            assert!(summary.complete);
            assert_eq!(pending.len(), 32);
        } else {
            assert!(!summary.complete);
            assert!(
                pending
                    .iter()
                    .any(|r| r.event.data["adapter_payload_truncated"] == true)
            );
        }
    }
}

#[test]
fn m338d_rd003_unterminated_final_record_recorded_when_backlog_full() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let spool = ActivitySpool::fixture_for_test(tempfile::tempfile().unwrap(), uid(123_456));
    let limits = ActivityLimits {
        max_backlog_events: 1,
        ..Default::default()
    };
    let collector = ActivityCollector::new(
        spool,
        collector_ctx(ActivityClient::Codex),
        Redactor::new(vec![]),
        limits,
    )
    .unwrap();
    assert_eq!(
        collector.channel_state(ActivityChannel::Hook, "attached", None),
        Admission::Recorded
    );
    ack_all(&collector);
    assert_eq!(
        collector.channel_state(ActivityChannel::Hook, "closed", None),
        Admission::Recorded
    );
    ack_all(&collector);
    collector
        .confirm_hook_drain(&HookPumpOutcome::default())
        .unwrap();

    let (tap, rx) = stdout_tap();
    let outcome = rt.block_on(async {
        tap.send(b"{\"type\":\"turn.started\"}\n{\"type\":").await;
        drop(tap);
        pump(collector.clone(), rx).await
    });
    assert_eq!(outcome.lines, 1);
    assert!(outcome.unterminated_final_record);
    ack_all(&collector);
    collector.channel_state(ActivityChannel::Stdout, "closed", None);
    ack_all(&collector);
    let summary = collector.finish().unwrap();
    assert!(!summary.complete);
    assert_eq!(summary.stdout.unwrap().invalid, 1);
}

#[test]
fn m338d_rd004_rd005_invalid_utf8_capture_and_codex_todo_truncation() {
    let mut bad =
        br#"{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"a"#.to_vec();
    bad.push(0xff);
    bad.extend_from_slice(b"b\"}}\n");
    let captured =
        parse_redacted_capture("codex", &bad, false, &adapter_ctx(), &Redactor::new(vec![]));
    assert!(
        captured.events.is_empty(),
        "RD004: invalid UTF-8 line must not be lossily decoded"
    );

    let items: Vec<_> = (0..33)
        .map(|i| json!({"text": format!("step {i}"), "completed": false}))
        .collect();
    let line =
        json!({"type": "item.updated", "item": {"id": "p", "type": "todo_list", "items": items}});
    let rec = normalize_stdout_record(
        "codex",
        &line.to_string(),
        &adapter_ctx(),
        &Redactor::new(vec![]),
    );
    assert_eq!(rec.disposition, RecordDisposition::Mapped);
    assert_eq!(rec.events[0]["data"]["items"].as_array().unwrap().len(), 32);
    assert_eq!(rec.events[0]["data"]["items_truncated"], true);
    assert_eq!(rec.events[0]["data"]["adapter_payload_truncated"], true);
}

#[test]
fn m338d_rd006_rd007_rd008_rd009_rd010_catalog_and_build_identity_bounds() {
    // RD006: 63 configured images stay within the 64-item wire ceiling.
    let many: Vec<String> = (0..63).map(|i| format!("worker-{i}:v1")).collect();
    assert_eq!(m338d_build_worker_images(&many).len(), 64);

    // RD007: 142-byte image reference yields a label <= 160 UTF-16 code units.
    let long_ref = format!("repo/{}:v1", "a".repeat(134));
    let built = m338d_build_worker_images(&[long_ref]);
    assert!(built[0].1.encode_utf16().count() <= 160);

    // RD008 & RD009: 109-char model label stays <= 128 UTF-16; remote client is not local.
    let remote = AiAssistantClient::new(AiAssistantConfig {
        endpoint: "https://api.openai.com/v1/chat/completions".into(),
        model: "m".repeat(109),
        api_key: None,
        allow_local_http: false,
        trust: JevTrust::default(),
        timeout_seconds: 6,
    })
    .unwrap();
    assert!(remote.provider_label().encode_utf16().count() <= 128);
    assert!(!remote.is_local_provider());

    let local = AiAssistantClient::new(AiAssistantConfig {
        endpoint: "http://127.0.0.1:11434/v1/chat/completions".into(),
        model: "qwen-local".into(),
        api_key: None,
        allow_local_http: true,
        trust: JevTrust::default(),
        timeout_seconds: 6,
    })
    .unwrap();
    assert!(local.is_local_provider());

    // RD010: 64-byte version round-trips through its 65-byte `v...` release name.
    let raw = format!("1.2.3+{}", "b".repeat(58));
    let first = resolve_product_version_from(Some(&raw), None, "4.5.6", None);
    let second = resolve_product_version_from(Some(&first.release), None, "4.5.6", None);
    assert_eq!(second.version, raw);
}

#[test]
fn m338d_rd011_rd012_workspace_touch_and_active_mission_priority() {
    let inst = uid(1);
    let tenant = uid(2);
    let ws = uid(8);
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

    // RD011: activity at t=159 (59s after t=100, idle_sleep=120s) persists last_active_at=159.
    store.m338d_insert_running_workspace_for_test(ws, inst, tenant, 1, 100, 120);
    store
        .touch_persistent_workspace_activity(
            &VerifiedUiProxySessionV1 {
                session_id: uid(99),
                workspace_id: ws,
                installation_id: inst,
                tenant_id: tenant,
                owner_principal_id: "owner-1".into(),
                owner_display_name: "Owner".into(),
                generation: 1,
                internal_ui_endpoint: "http://127.0.0.1:8080".into(),
                proxy_hmac_key: vec![0; 32],
                expires_at: 1000,
                data_workspace_id: None,
                data_workspace_slug: None,
            },
            159,
        )
        .unwrap();
    assert_eq!(store.m338d_workspace_last_active_at_for_test(ws), 159);

    // RD012: 100 newer ended ops cannot evict the 1 older active op from dashboard query.
    let active_op = uid(1001);
    store.m338d_insert_mission_op_for_test(active_op, inst, tenant, 1, true);
    for i in 2..=101_u128 {
        store.m338d_insert_mission_op_for_test(uid(1000 + i), inst, tenant, i as i64, false);
    }
    let rows = store
        .list_mission_operations_for_human_dashboard(inst, tenant, None, 100)
        .unwrap();
    assert_eq!(rows.len(), 100);
    assert!(
        rows.iter()
            .any(|r| r.operation_id == active_op && r.quota_held)
    );
}

pub(crate) struct CountingBackend(pub(crate) std::sync::Arc<std::sync::Mutex<Vec<String>>>);

impl crate::runtime::kubernetes::job::MissionRuntimeBackend for CountingBackend {
    fn cluster_id(&self) -> &str {
        "lab"
    }
    fn namespace(&self) -> &str {
        "ns"
    }
    fn check_sandbox_qualified<'a>(
        &'a self,
        _: crate::runtime::kubernetes::MissionResourceProfileV1,
        _: Option<&'a str>,
        _: Option<&'a str>,
    ) -> crate::runtime::kubernetes::job::BackendFuture<
        'a,
        Option<crate::runtime::kubernetes::runtime_class::RuntimeClassObservation>,
    > {
        Box::pin(async { Ok(None) })
    }
    fn create_job<'a>(
        &'a self,
        _: &'a crate::runtime::kubernetes::job::JobLaunchSpec,
    ) -> crate::runtime::kubernetes::job::BackendFuture<
        'a,
        crate::runtime::kubernetes::job::ObservedJob,
    > {
        Box::pin(async { Err(crate::runtime::kubernetes::job::KubernetesJobError::AlreadyExists) })
    }
    fn get_job<'a>(
        &'a self,
        name: &'a str,
    ) -> crate::runtime::kubernetes::job::BackendFuture<
        'a,
        Option<crate::runtime::kubernetes::job::ObservedJob>,
    > {
        self.0.lock().unwrap().push(name.to_owned());
        Box::pin(async {
            Err(crate::runtime::kubernetes::job::KubernetesJobError::PreconditionConflict)
        })
    }
    fn observe_job_pods<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> crate::runtime::kubernetes::job::BackendFuture<
        'a,
        Vec<crate::runtime::kubernetes::job::ObservedJobPod>,
    > {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn delete_job_with_uid<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> crate::runtime::kubernetes::job::BackendFuture<
        'a,
        crate::runtime::kubernetes::job::DeleteJobOutcome,
    > {
        Box::pin(async { Ok(crate::runtime::kubernetes::job::DeleteJobOutcome::AlreadyAbsent) })
    }
}

#[test]
fn m338d_rd013_repeated_refreshes_rotate_and_visit_seventeenth_active_operation() {
    use crate::aifm::AifmAllowedImageV1;
    use crate::aifm::auth::{AifmMachineCredentialConfig, AifmMachineRole};
    use crate::aifm::service::{AifmService, AifmServiceRuntimeOptions, SystemClock};
    use std::collections::HashSet;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    let state_dir = root.join("state");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let tok_path = root.join("read.tok");
    std::fs::write(&tok_path, "m338d-rd013-token-00000000000000000001").unwrap();
    std::fs::set_permissions(&tok_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let (inst, tenant) = (uid(71), uid(72));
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
        principal_id: uid(73),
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
    for i in 1..=17_u128 {
        svc.m338d_store_for_test().m338d_insert_mission_op_for_test(
            uid(2000 + i),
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
        for _ in 0..3 {
            let page = svc
                .list_ephemeral_sandboxes_for_human_scoped(tenant, None)
                .await
                .unwrap();
            assert_eq!(page.items.len(), 17);
        }
    });
    let unique: HashSet<_> = visits.lock().unwrap().iter().cloned().collect();
    assert_eq!(unique.len(), 17);
}
