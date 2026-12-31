use super::*;
use crate::{
    aifm::{
        AifmClock, AifmService, PERSISTENT_WORKSPACE_SCHEMA_V1,
        PersistentWorkspaceC14RelayConfigV1, PersistentWorkspaceRecordV1,
        PersistentWorkspaceResourcesV1, PersistentWorkspaceRuntimeKindV1,
        PersistentWorkspaceStateV1, build_kubernetes_workspace_pod,
    },
    api::gateway_router,
    audit::Store,
    guard_v1::{
        CONTRACT_V1_1,
        policy::{GuardV1Config, GuardV1PolicyRules, GuardV1TenantConfig},
        wire::{
            GuardCapabilitiesResponseV1, GuardEvaluateResponseV1_1, GuardHealthResponseV1_1,
            WireGuardDecision,
        },
    },
    policy::Policy,
    redaction::Redactor,
    runtime::kubernetes::{
        DeleteJobOutcome, JobLaunchSpec, KubernetesJobError, MissionRequestPurpose,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation, job::BackendFuture,
    },
};
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use ring::hmac;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};
use tower::ServiceExt;
use uuid::Uuid;

struct AtomicClock(AtomicI64);
impl AifmClock for AtomicClock {
    fn now_unix(&self) -> i64 {
        self.0.load(Ordering::Relaxed)
    }
}

struct DummyMissionBackend;
impl MissionRuntimeBackend for DummyMissionBackend {
    fn cluster_id(&self) -> &str {
        "cldb-114"
    }
    fn namespace(&self) -> &str {
        "ai-guard"
    }
    fn check_sandbox_qualified<'a>(
        &'a self,
        _: MissionResourceProfileV1,
        _: Option<&'a str>,
        _: Option<&'a str>,
    ) -> BackendFuture<'a, Option<RuntimeClassObservation>> {
        Box::pin(async { Ok(None) })
    }
    fn create_job<'a>(&'a self, _: &'a JobLaunchSpec) -> BackendFuture<'a, ObservedJob> {
        Box::pin(async { Err(KubernetesJobError::AlreadyExists) })
    }
    fn get_job<'a>(&'a self, _: &'a str) -> BackendFuture<'a, Option<ObservedJob>> {
        Box::pin(async { Ok(None) })
    }
    fn observe_job_pods<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BackendFuture<'a, Vec<ObservedJobPod>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn get_job_for<'a>(
        &'a self,
        _: MissionRequestPurpose,
        _: &'a str,
    ) -> BackendFuture<'a, Option<ObservedJob>> {
        Box::pin(async { Ok(None) })
    }
    fn delete_job_with_uid<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BackendFuture<'a, DeleteJobOutcome> {
        Box::pin(async { Ok(DeleteJobOutcome::AlreadyAbsent) })
    }
}

fn expected_workspace_creds(
    proxy_hmac_key: &[u8],
    tenant_id: Uuid,
    workspace_id: Uuid,
    generation: u64,
) -> (String, String) {
    let key = hmac::Key::new(hmac::HMAC_SHA256, proxy_hmac_key);
    let mut tok_msg = b"aiguard.guardport.workspace_token.v2\0".to_vec();
    tok_msg.extend_from_slice(tenant_id.to_string().as_bytes());
    tok_msg.push(b'\n');
    tok_msg.extend_from_slice(workspace_id.to_string().as_bytes());
    tok_msg.push(b'\n');
    tok_msg.extend_from_slice(generation.to_string().as_bytes());
    let tok_mac = hex::encode(hmac::sign(&key, &tok_msg).as_ref());
    let token = format!("aigw1.{tenant_id}.{workspace_id}.{tok_mac}");

    let mut hmac_msg = b"aiguard.guardport.workspace_hmac.v2\0".to_vec();
    hmac_msg.extend_from_slice(tenant_id.to_string().as_bytes());
    hmac_msg.push(b'\n');
    hmac_msg.extend_from_slice(workspace_id.to_string().as_bytes());
    hmac_msg.push(b'\n');
    hmac_msg.extend_from_slice(generation.to_string().as_bytes());
    let signing_key_text = hex::encode(hmac::sign(&key, &hmac_msg).as_ref());
    (token, signing_key_text)
}

fn make_ws_record(
    installation_id: Uuid,
    tenant_id: Uuid,
    ws_id: Uuid,
    owner: &str,
    tag: &str,
    now: i64,
) -> PersistentWorkspaceRecordV1 {
    PersistentWorkspaceRecordV1 {
        schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
        workspace_id: ws_id,
        installation_id,
        tenant_id,
        data_workspace_id: None,
        data_workspace_slug: None,
        owner_principal_id: owner.into(),
        owner_display_name: owner.into(),
        label: format!("ws-{tag}"),
        state: PersistentWorkspaceStateV1::Running,
        generation: 1,
        runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
        image_digest: format!("sha256:{}", "a".repeat(64)),
        image_ref: format!("registry.invalid/unleash@sha256:{}", "a".repeat(64)),
        volume_name: format!("aig-pw-vol-{tag}"),
        workload_name: format!("aig-pw-wl-{tag}"),
        internal_ui_endpoint: Some("http://10.42.0.10:3000".into()),
        ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
        resources: PersistentWorkspaceResourcesV1::default(),
        idle_sleep_secs: 1800,
        ttl_secs: 86_400,
        c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
            relay_url: "https://relay.invalid:8447".into(),
            model_profile_id: "claude-sonnet-managed".into(),
            mtls_secret_name: Some("unleash-worker-mtls".into()),
            guardport_url: "https://guardport.invalid:8443".into(),
            return_url: None,
            internal_ui_port: 3000,
            relay_token: None,
        },
        latest_checkpoint_sha256: None,
        latest_checkpoint_bytes: None,
        storage_bytes_used: 0,
        created_at: now,
        updated_at: now,
        last_active_at: now,
        expires_at: now + 3600,
        killed_at: None,
        kill_reason: None,
    }
}

fn eval_request_body(req_id: &str, eval_id: &str, action_kind: &str, verb: &str) -> Value {
    let deadline_ms = chrono::Utc::now().timestamp_millis() + 60_000;
    json!({
        "schema_version": CONTRACT_V1_1,
        "request_id": req_id,
        "authorization_evaluation_id": eval_id,
        "action_id": "act-cldb-114",
        "action_kind": action_kind,
        "verb": verb,
        "subject": {
            "kind": "invocation",
            "canonical_key": "principal:spoofed-subject",
            "principal_id": "spoofed-subject",
            "cause_ref": "workspace:cldb-114"
        },
        "target_scope": "project:cldb114",
        "resources": ["path:/workspace/hello.txt"],
        "resource_count": 1,
        "policy_digest": "sha256:policy-114",
        "intent_digest": "sha256:intent-114",
        "action_deadline_ms": deadline_ms,
        "isolation_requirements": {
            "mode": "strict",
            "require_process_confinement": true,
            "required_capabilities": []
        }
    })
}

#[tokio::test]
async fn cldb_114_workspace_guard_identity_scopes_routes_signatures_quotas_and_pod_mounts() {
    let tmp = tempfile::Builder::new()
        .prefix("cldb114-")
        .tempdir_in(std::env::temp_dir())
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let tenant_id = Uuid::new_v4();
    let installation_id = Uuid::new_v4();
    let ws_a = Uuid::new_v4();
    let ws_b = Uuid::new_v4();
    let now = chrono::Utc::now().timestamp();
    let clock = Arc::new(AtomicClock(AtomicI64::new(now)));

    let key_a = [0x11u8; 32];
    let key_b = [0x22u8; 32];
    let (tok_a, hmac_a) = expected_workspace_creds(&key_a, tenant_id, ws_a, 1);
    let (tok_b, hmac_b) = expected_workspace_creds(&key_b, tenant_id, ws_b, 1);

    let service = AifmService::in_memory_for_test(
        tenant_id,
        installation_id,
        HashMap::new(),
        Arc::new(DummyMissionBackend),
        Arc::clone(&clock) as Arc<dyn AifmClock>,
    )
    .unwrap();
    let rec_a = make_ws_record(installation_id, tenant_id, ws_a, "alice@tenant", "a", now);
    let rec_b = make_ws_record(installation_id, tenant_id, ws_b, "bob@tenant", "b", now);
    service
        .store()
        .create_persistent_workspace(&rec_a, &key_a, "alice@tenant", None, now)
        .unwrap();
    service
        .store()
        .create_persistent_workspace(&rec_b, &key_b, "bob@tenant", None, now)
        .unwrap();

    // 1. Verify K8s Pod projected volume carries all 5 files and zero tenant secrets.
    let pod = build_kubernetes_workspace_pod(
        "ai-guard",
        &rec_a,
        "ai-guard-unleash-workspace-worker",
        "gvisor",
        Some("unleash-worker-mtls"),
        "aig-pw-wl-a-hmac",
        Some("https://workspaces.example.invalid"),
    )
    .unwrap();
    let mtls_vol = pod["spec"]["volumes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == "worker-mtls")
        .expect("worker-mtls volume must exist");
    assert_eq!(
        mtls_vol["projected"]["defaultMode"],
        json!(256),
        "CLDB-114: worker-mtls must be a projected volume with defaultMode 256 (0400)"
    );
    let sources = mtls_vol["projected"]["sources"]
        .as_array()
        .expect("CLDB-114: worker-mtls projected sources missing");
    assert_eq!(sources.len(), 2);
    assert_eq!(
        sources[0]["secret"]["items"],
        json!([
            { "key": "tls.crt", "path": "tls.crt" },
            { "key": "tls.key", "path": "tls.key" },
            { "key": "ca.crt", "path": "ca.crt" }
        ])
    );
    assert_eq!(sources[1]["secret"]["name"], json!("aig-pw-wl-a-hmac"));
    assert_eq!(
        sources[1]["secret"]["items"],
        json!([
            { "key": "workspace-guard.token", "path": "workspace-guard.token" },
            { "key": "workspace-guard-hmac.key", "path": "workspace-guard-hmac.key" }
        ])
    );
    let pod_json_str = serde_json::to_string(&pod).unwrap();
    assert!(!pod_json_str.contains("guard-v1-runner.token"));
    assert!(!pod_json_str.contains("guard-v1-hmac.key"));

    // 2. Build real GatewayState + GuardPort v1.1 router.
    let tenant_hmac = b"tenant-shared-guard-hmac-key-0123456789abcdef".to_vec();
    let tenant_runner_tok = "tenant-runner-token-0123456789abcdef0123456789";
    let rules = GuardV1PolicyRules {
        max_requests_per_second: 3,
        ..GuardV1PolicyRules::default()
    };
    let mut guard_cfg = GuardV1Config::default();
    let tenant_cfg = GuardV1TenantConfig {
        hmac_key: Some(tenant_hmac.clone()),
        hmac_key_id: Some("tenant-kid-1".into()),
        hmac_previous_keys: Vec::new(),
        allow_unsigned_responses: false,
        require_local_human_approval: false,
        runner_token: Some(tenant_runner_tok.into()),
        viewer_token: None,
        mtls_allowed_identities: Vec::new(),
        peer_credentials: Vec::new(),
        rules,
    };
    guard_cfg.tenants.insert(tenant_id.to_string(), tenant_cfg);

    let store = Arc::new(
        Store::open_for_tenant(
            &tmp.path().join("tenant.sqlite"),
            &tenant_id.to_string(),
            Redactor::new(vec![]),
            10_000,
        )
        .unwrap(),
    );
    let state = GatewayState::new(
        Arc::clone(&store),
        tenant_runner_tok.into(),
        "tenant-viewer-token-0123456789abcdef0123456789".into(),
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .with_aifm(Arc::clone(&service), Redactor::new(vec![]))
    .unwrap()
    .with_guard_v1(guard_cfg)
    .unwrap();
    let app = gateway_router(state);

    // 3. GET /v1/health with workspace A token -> 200 signed with workspace A's key (NOT tenant key).
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        StatusCode::OK,
        "CLDB-114: workspace token must access GET /v1/health"
    );
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let health: GuardHealthResponseV1_1 = serde_json::from_slice(&bytes).unwrap();
    let sig = health
        .signature_sha256
        .clone()
        .expect("CLDB-114: health response must be HMAC-signed");
    let mut expected_health = health.clone();
    expected_health.sign_hmac(hmac_a.as_bytes()).unwrap();
    assert_eq!(
        Some(sig.as_str()),
        expected_health.signature_sha256.as_deref(),
        "CLDB-114: health response must be signed with workspace-guard-hmac.key UTF-8 bytes"
    );
    let mut wrong_tenant_sig = health.clone();
    wrong_tenant_sig.sign_hmac(&tenant_hmac).unwrap();
    assert_ne!(
        Some(sig.as_str()),
        wrong_tenant_sig.signature_sha256.as_deref()
    );

    // 4. GET /v1/capabilities (without explicit contract header negotiation) -> 200 signed with ws A key.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/capabilities")
                .header("authorization", format!("Bearer {tok_a}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let caps: GuardCapabilitiesResponseV1 = serde_json::from_slice(&bytes).unwrap();
    let mut expected_caps = caps.clone();
    expected_caps.sign_hmac(hmac_a.as_bytes()).unwrap();
    assert_eq!(caps.signature_sha256, expected_caps.signature_sha256);

    // 5. POST /v1/evaluate with workspace A token -> 200 Allow signed with ws A key.
    let body_eval = eval_request_body("req-a-1", "eval-a-1", "local_read", "fs.read_file");
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&body_eval).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
    let eval_resp: GuardEvaluateResponseV1_1 = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(eval_resp.decision, WireGuardDecision::Allow);
    let mut expected_eval = eval_resp.clone();
    expected_eval.sign_hmac(hmac_a.as_bytes()).unwrap();
    assert_eq!(eval_resp.signature_sha256, expected_eval.signature_sha256);

    // 6. Forbidden routes: POST /v1/revocations, GET /v1/policy/summary, GET /v1/audit/{ref} -> 403!
    let rev_body = json!({
        "schema_version": CONTRACT_V1_1,
        "request_id": "rev-attempt-1",
        "revocation_id": "rev-1",
        "subject_kind": "tenant",
        "subject_key": format!("tenant:{tenant_id}"),
        "scope": "global",
        "reason": "privilege escalation attempt",
        "actor_id": "attacker"
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/revocations")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&rev_body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        StatusCode::FORBIDDEN,
        "CLDB-114: workspace token MUST receive 403 Forbidden on POST /v1/revocations"
    );

    for forbidden_get in ["/v1/policy/summary", "/v1/audit/audit:test:seq:1"] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(forbidden_get)
                    .header("authorization", format!("Bearer {tok_a}"))
                    .header("x-unleash-guard-contract", CONTRACT_V1_1)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "CLDB-114: workspace token MUST receive 403 Forbidden on GET {forbidden_get}"
        );
    }

    // 7. Tampered token -> 401 Unauthorized.
    let mut tampered = tok_a.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == '0' { '1' } else { '0' });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tampered}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 8. Cross-workspace approval isolation: Phase 1 require_approval for ws_a cannot be resolved by ws_b.
    let mut p1_body = eval_request_body("req-p1-a", "eval-p1-a", "local_write", "fs.write_file");
    p1_body["resources"] = json!(["path:/tmp/outside-workspace.txt"]);
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header(
                    "x-unleash-guard-mapping-profile",
                    crate::guard_v1::approval::MappingProfile::ApprovalV1.as_str(),
                )
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&p1_body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let p1_resp: GuardEvaluateResponseV1_1 =
        serde_json::from_slice(&to_bytes(resp.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    assert_eq!(p1_resp.decision, WireGuardDecision::RequireApproval);
    let p1_approval_digest = p1_resp
        .constraints
        .iter()
        .find_map(|c| c.parameters.get("approval_digest").cloned())
        .expect("Phase 1 approval_v1 must emit approval_digest constraint");

    let mut p2_body = eval_request_body("req-p2-b", "eval-p2-b", "local_write", "fs.write_file");
    p2_body["resources"] = json!(["path:/tmp/outside-workspace.txt"]);
    p2_body["approval_resolution"] = json!({
        "approval_id": "appr-1",
        "previous_evaluation_id": "eval-p1-a",
        "decision": "approved",
        "actor_id": "operator@tenant",
        "decided_at_ms": chrono::Utc::now().timestamp_millis(),
        "approval_digest": p1_approval_digest
    });
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_b}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header(
                    "x-unleash-guard-mapping-profile",
                    crate::guard_v1::approval::MappingProfile::ApprovalV1.as_str(),
                )
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&p2_body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let p2_resp: GuardEvaluateResponseV1_1 =
        serde_json::from_slice(&to_bytes(resp.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    assert_eq!(
        p2_resp.decision,
        WireGuardDecision::Deny,
        "CLDB-114: approval granted to workspace A MUST be denied when presented by workspace B"
    );
    let mut expected_p2 = p2_resp.clone();
    expected_p2.sign_hmac(hmac_b.as_bytes()).unwrap();
    assert_eq!(p2_resp.signature_sha256, expected_p2.signature_sha256);

    // 9. Per-workspace rate-limit isolation: exhaust ws_a (limit=3/s; already made 2 evaluates),
    //    3rd succeeds, 4th gets 429, while ws_b STILL gets 200 OK!
    let b3 = eval_request_body("req-a-3", "eval-a-3", "local_read", "fs.read_file");
    let r3 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&b3).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r3.status(), StatusCode::OK);

    let b4 = eval_request_body("req-a-4", "eval-a-4", "local_read", "fs.read_file");
    let r4 = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&b4).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r4.status(), StatusCode::TOO_MANY_REQUESTS);

    let b_ok = eval_request_body("req-b-ok", "eval-b-ok", "local_read", "fs.read_file");
    let rb = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/evaluate")
                .header("authorization", format!("Bearer {tok_b}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&b_ok).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        rb.status(),
        StatusCode::OK,
        "CLDB-114: exhausting workspace A quota must not throttle workspace B"
    );

    // 10. Pause & expiration -> 401 Unauthorized.
    service
        .store()
        .mark_persistent_workspace_paused(installation_id, tenant_id, ws_a, "test", "pause", now)
        .unwrap();
    let r_paused = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tok_a}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        r_paused.status(),
        StatusCode::UNAUTHORIZED,
        "CLDB-114: paused workspace token MUST return 401 Unauthorized"
    );

    // Advance clock past ws_b expiry -> 401 Unauthorized.
    clock.0.store(now + 10_000, Ordering::Relaxed);
    let r_exp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tok_b}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        r_exp.status(),
        StatusCode::UNAUTHORIZED,
        "CLDB-114: expired workspace token MUST return 401 Unauthorized"
    );
}

#[tokio::test]
async fn fb01_workspace_guard_token_resolves_slug_tenant_via_human_tenant_aliases() {
    let tmp = tempfile::Builder::new()
        .prefix("fb01-alias-")
        .tempdir_in(std::env::temp_dir())
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let aliased_uuid = Uuid::new_v4();
    let unaliased_uuid = Uuid::new_v4();
    let installation_id = Uuid::new_v4();
    let ws_ok = Uuid::new_v4();
    let ws_unaliased = Uuid::new_v4();
    let now = chrono::Utc::now().timestamp();
    let clock = Arc::new(AtomicClock(AtomicI64::new(now)));

    let key_ok = [0x33u8; 32];
    let key_unaliased = [0x44u8; 32];
    let (tok_ok, hmac_ok) = expected_workspace_creds(&key_ok, aliased_uuid, ws_ok, 1);
    let (tok_unaliased, _) =
        expected_workspace_creds(&key_unaliased, unaliased_uuid, ws_unaliased, 1);

    let service = AifmService::in_memory_for_test(
        aliased_uuid,
        installation_id,
        HashMap::new(),
        Arc::new(DummyMissionBackend),
        Arc::clone(&clock) as Arc<dyn AifmClock>,
    )
    .unwrap();
    service
        .attach_human_tenant_aliases(std::collections::BTreeMap::from([(
            "entreprise-a".to_owned(),
            aliased_uuid,
        )]))
        .unwrap();

    let rec_ok = make_ws_record(
        installation_id,
        aliased_uuid,
        ws_ok,
        "alice@tenant",
        "ok",
        now,
    );
    let rec_unaliased = make_ws_record(
        installation_id,
        unaliased_uuid,
        ws_unaliased,
        "eve@tenant",
        "noalias",
        now,
    );
    service
        .store()
        .create_persistent_workspace(&rec_ok, &key_ok, "alice@tenant", None, now)
        .unwrap();
    service
        .store()
        .create_persistent_workspace(&rec_unaliased, &key_unaliased, "eve@tenant", None, now)
        .unwrap();

    // Gateway store registers the human tenant slug ("entreprise-a"), matching QA production topology,
    // while workspace tokens carry the canonical AIFM tenant UUID.
    let store = Arc::new(
        Store::open_for_tenant(
            &tmp.path().join("entreprise-a.sqlite"),
            "entreprise-a",
            Redactor::new(vec![]),
            10_000,
        )
        .unwrap(),
    );
    let mut guard_cfg = GuardV1Config::default();
    guard_cfg.tenants.insert(
        "entreprise-a".into(),
        GuardV1TenantConfig {
            hmac_key: Some("tenant-hmac-secret-0123456789abcdef".into()),
            hmac_key_id: Some("kid-slug-1".into()),
            hmac_previous_keys: Vec::new(),
            allow_unsigned_responses: false,
            require_local_human_approval: false,
            runner_token: Some("runner-token-0123456789abcdef0123456789".into()),
            viewer_token: None,
            mtls_allowed_identities: Vec::new(),
            peer_credentials: Vec::new(),
            rules: GuardV1PolicyRules::default(),
        },
    );
    let state = GatewayState::new(
        Arc::clone(&store),
        "runner-token-0123456789abcdef0123456789".into(),
        "viewer-token-0123456789abcdef0123456789".into(),
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .with_aifm(Arc::clone(&service), Redactor::new(vec![]))
    .unwrap()
    .with_guard_v1(guard_cfg)
    .unwrap();
    let app = gateway_router(state);

    // 1. Aliased UUID resolves cleanly to "entreprise-a" and returns 200 signed with workspace HMAC.
    let ok_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tok_ok}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        ok_resp.status(),
        StatusCode::OK,
        "FB-01: workspace token with aliased tenant UUID must succeed on slug-keyed gateway"
    );
    let ok_bytes = to_bytes(ok_resp.into_body(), 1024 * 1024).await.unwrap();
    let health: GuardHealthResponseV1_1 = serde_json::from_slice(&ok_bytes).unwrap();
    let sig = health.signature_sha256.clone().expect("HMAC signature");
    let mut expected = health.clone();
    expected.sign_hmac(hmac_ok.as_bytes()).unwrap();
    assert_eq!(Some(sig.as_str()), expected.signature_sha256.as_deref());

    // 2. Unaliased UUID MUST still fail closed with 401 Unauthorized.
    let fail_resp = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/v1/health")
                .header("authorization", format!("Bearer {tok_unaliased}"))
                .header("x-unleash-guard-contract", CONTRACT_V1_1)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        fail_resp.status(),
        StatusCode::UNAUTHORIZED,
        "FB-01: unaliased tenant UUID must remain rejected fail-closed"
    );
}
