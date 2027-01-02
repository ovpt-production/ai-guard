//! M321 Phase 1 — Permanent Backend Integration & Security Tests for AI-Guard:
//! - `LEV-04`: `POST /api/v1/human/approvals/batch-decide` (bounds <= 50, reason >= 3, RBAC, audit),
//!   `GET /api/v1/human/suite/pending-summary` & `GET /api/v1/human/suite/approvals-feed` + anti-SSRF peer allowlist
//! - `LEV-09`: `POST /api/v1/human/policies/models/toggle` (inline model toggle + audit + default model protection)
//! - `LEV-21`: `GET /api/v1/human/me/requests-and-blocks` & `POST /api/v1/human/me/egress-request` (STRICT personal isolation, zero cross-user leak),
//!   `POST /api/v1/human/emergency/contain` (Admin RBAC + MFA Step-Up 428 -> 200 + kill-switch + audit),
//!   server search & export on `/api/v1/human/events` and `/api/v1/human/admin/usage` + `/api/v1/human/admin/usage/export`
//! - `LEV-18`: `POST /api/v1/human/suite/provision-workspace` (idempotency + audit),
//!   `GET /api/v1/human/suite/idp-mapping-preview`,
//!   `POST /api/v1/human/suite/emergency-revoke` (Admin RBAC + MFA Step-Up 428 -> 200 + `confirm_subject` exact match + audit)
mod support;

use agentsandbox::{
    api::{
        GatewayState, TenantGateway, dashboard_router_with_human_mode, gateway_router,
        validate_suite_peer_url,
    },
    audit::{EventQuery, Store},
    identity::*,
    model::{Decision, Event, Outcome},
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    Json as AxumJson, Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Method, Request, StatusCode},
    routing::post,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex as StdMutex},
};
use tower::ServiceExt;
use uuid::Uuid;

static SUITE_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct EnvGuard {
    saved: Vec<(String, Option<String>)>,
}

impl EnvGuard {
    fn set(vars: &[(&str, Option<&str>)]) -> Self {
        let mut saved = Vec::with_capacity(vars.len());
        for (k, v) in vars {
            saved.push(((*k).to_owned(), std::env::var(k).ok()));
            unsafe {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (k, prev) in self.saved.drain(..).rev() {
            unsafe {
                match prev {
                    Some(val) => std::env::set_var(&k, val),
                    None => std::env::remove_var(&k),
                }
            }
        }
    }
}

fn principal(account_id: &str) -> PrincipalRefV1 {
    PrincipalRefV1::HumanLocal {
        installation_id: "909d9572-f1a2-4a53-ad8b-a741030a2b18".into(),
        account_id: account_id.into(),
    }
}

fn operator() -> PrincipalRefV1 {
    PrincipalRefV1::LegacyControl {
        credential_id: "m321-fixture-operator".into(),
        role: LegacyControlRoleV1::Runner,
    }
}

fn id_change(change: IdentityChangeV1) -> IdentityMutationV1 {
    IdentityMutationV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        actor: operator(),
        change,
    }
}

fn provision_human(
    p: PrincipalRefV1,
    display_name: &str,
    tenant: &str,
    token: &str,
    capabilities: BTreeSet<HumanCapabilityV1>,
) -> LocalHumanProvisionV1 {
    LocalHumanProvisionV1 {
        version: 1,
        mutations: [
            id_change(IdentityChangeV1::Account {
                expected_revision: 0,
                account: HumanAccountV1 {
                    version: 1,
                    principal: p.clone(),
                    display_name: display_name.into(),
                    revision: 1,
                    active: true,
                },
            }),
            id_change(IdentityChangeV1::Credential {
                expected_revision: 0,
                binding: LocalCredentialV1 {
                    version: 1,
                    credential_id: Uuid::new_v4().to_string(),
                    principal: p.clone(),
                    sha256_digest: hex::encode(Sha256::digest(token.as_bytes())),
                    revision: 1,
                    active: true,
                    expires_at: None,
                },
            }),
            id_change(IdentityChangeV1::Membership {
                expected_revision: 0,
                membership: MembershipV1 {
                    version: 1,
                    membership_id: Uuid::new_v4().to_string(),
                    principal: p,
                    tenant_id: tenant.into(),
                    organization_scope: "org-m321".into(),
                    revision: 1,
                    active: true,
                    capabilities,
                },
            }),
        ],
    }
}

fn open_migrated_store(path: &std::path::Path, tenant: &str) -> Arc<Store> {
    let store = Store::open_for_tenant(path, tenant, Redactor::new(vec![]), 20_000).unwrap();
    store
        .migrate_control_v3(&path.with_extension("before-v3"))
        .unwrap();
    store
        .migrate_identity_v4(&path.with_extension("before-v4"))
        .unwrap();
    store
        .migrate_human_access_v5(&path.with_extension("before-v5"))
        .unwrap();
    store
        .migrate_workload_v6(&path.with_extension("before-v6"))
        .unwrap();
    store
        .migrate_human_brokers_v7(&path.with_extension("before-v7"))
        .unwrap();
    store
        .migrate_kubernetes_create_v8(&path.with_extension("before-v8"))
        .unwrap();
    store
        .migrate_kubernetes_policy_v9(&path.with_extension("before-v9"))
        .unwrap();
    store
        .migrate_human_workers_v10(&path.with_extension("before-v10"))
        .unwrap();
    store
        .migrate_human_rights_v2(&path.with_extension("before-rights"))
        .unwrap();
    Arc::new(store)
}

struct M321Fixture {
    _dir: tempfile::TempDir,
    store: Arc<Store>,
    router: Router,
    admin_token: String,
    alice_token: String,
    bob_token: String,
    approver_token: String,
    _admin_principal: PrincipalRefV1,
    _alice_principal: PrincipalRefV1,
    _bob_principal: PrincipalRefV1,
    _approver_principal: PrincipalRefV1,
}

impl M321Fixture {
    fn new() -> Self {
        let dir = support::private_tempdir();
        let store = open_migrated_store(&dir.path().join("tenant-m321.sqlite"), "tenant-m321");

        let admin_token = generate_local_credential().unwrap();
        let alice_token = generate_local_credential().unwrap();
        let bob_token = generate_local_credential().unwrap();
        let approver_token = generate_local_credential().unwrap();

        let admin_principal = principal("11111111-1111-4111-8111-111111111111");
        let alice_principal = principal("22222222-2222-4222-8222-222222222222");
        let bob_principal = principal("33333333-3333-4333-8333-333333333333");
        let approver_principal = principal("44444444-4444-4444-8444-444444444444");

        let admin_caps: BTreeSet<HumanCapabilityV1> = HumanCapabilityV1::ALL.into_iter().collect();
        let personal_caps = BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::LaunchSession,
            HumanCapabilityV1::SendSessionMessage,
            HumanCapabilityV1::StopSession,
        ]);
        // Documented approver-only persona: ApproveLaunch opens Administration
        // without tenant administration or ApproveEgress.
        let approver_caps = BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::ApproveLaunch,
        ]);

        store
            .provision_local_human(&provision_human(
                admin_principal.clone(),
                "SecOps Admin",
                "tenant-m321",
                &admin_token,
                admin_caps,
            ))
            .unwrap();
        store
            .provision_local_human(&provision_human(
                alice_principal.clone(),
                "Alice Analyst",
                "tenant-m321",
                &alice_token,
                personal_caps.clone(),
            ))
            .unwrap();
        store
            .provision_local_human(&provision_human(
                bob_principal.clone(),
                "Bob Developer",
                "tenant-m321",
                &bob_token,
                personal_caps,
            ))
            .unwrap();
        store
            .provision_local_human(&provision_human(
                approver_principal.clone(),
                "Launch Approver",
                "tenant-m321",
                &approver_token,
                approver_caps,
            ))
            .unwrap();

        // Register resource grants for Alice & Bob sessions so event/block isolation is tested end-to-end
        for (owner, session_id) in [
            (&alice_principal, "ws-alice-001"),
            (&bob_principal, "ws-bob-001"),
        ] {
            let mut seed_ev = Event::new("session.started");
            seed_ev.session_id = Some(session_id.into());
            seed_ev.data = json!({ "label": session_id });
            store.append(seed_ev).unwrap();

            store
                .mutate_identity(&id_change(IdentityChangeV1::ResourceGrant {
                    expected_revision: 0,
                    grant: ResourceGrantV1 {
                        version: 1,
                        tenant_id: "tenant-m321".into(),
                        organization_scope: "org-m321".into(),
                        resource: ResourceRefV1 {
                            kind: ResourceKindV1::Session,
                            resource_id: session_id.into(),
                        },
                        owner: owner.clone(),
                        revision: 1,
                        active: true,
                        shares: vec![],
                    },
                }))
                .unwrap();
        }

        let runner = generate_local_credential().unwrap();
        let state = GatewayState::for_tenants(
            vec![TenantGateway {
                tenant_id: "tenant-m321".into(),
                store: Arc::clone(&store),
                runner_token: runner,
                viewer_token: "m321-viewer-token-000000000000000000001".into(),
            }],
            Policy::default(),
            None,
            Redactor::new(vec![]),
        )
        .unwrap();
        let router = gateway_router(state);

        Self {
            _dir: dir,
            store,
            router,
            admin_token,
            alice_token,
            bob_token,
            approver_token,
            _admin_principal: admin_principal,
            _alice_principal: alice_principal,
            _bob_principal: bob_principal,
            _approver_principal: approver_principal,
        }
    }

    async fn call(
        &self,
        method: Method,
        uri: &str,
        bearer: &str,
        ctx: Option<&str>,
        step_up: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {bearer}"));
        if let Some(c) = ctx {
            req = req.header("x-aiguard-context", c);
        }
        if let Some(su) = step_up {
            req = req.header("x-aiguard-step-up", su);
        }
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(serde_json::to_vec(&v).unwrap())
            }
            None => Body::empty(),
        };
        let resp = self
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 262_144).await.unwrap();
        let json = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
        (status, json)
    }

    async fn context_for(&self, bearer: &str, mode: &str) -> String {
        let (st, id) = self
            .call(
                Method::GET,
                "/api/v1/human/identity",
                bearer,
                None,
                None,
                None,
            )
            .await;
        assert_eq!(st, StatusCode::OK, "identity failed: {id}");
        id["contexts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["mode"] == mode)
            .unwrap_or_else(|| panic!("no context with mode={mode} in {id}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

// ============================================================================
// 1. LEV-04: Batch Decide (bounds <= 50, mandatory reason >= 3, RBAC, audit)
// ============================================================================

#[tokio::test]
async fn m321_approvals_batch_decide_bounds_reason_rbac_and_audit() {
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    // Personal user -> 403 Forbidden
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/approvals/batch-decide",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "ids": ["req_001"],
                "decision": "approve",
                "reason": "Unauthorized attempt"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // > 50 items -> 400 Bad Request
    let too_many: Vec<String> = (0..51).map(|i| format!("req_{i}")).collect();
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/approvals/batch-decide",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "ids": too_many,
                "decision": "approve",
                "reason": "Bulk approve over cap"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Reason < 3 chars -> 400 Bad Request
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/approvals/batch-decide",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "ids": ["req_001"],
                "decision": "approve",
                "reason": "ok"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Create 2 personal egress requests from Alice, then batch-approve them with TTL=60
    let (st1, req1) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "api.github.com",
                "port": 443,
                "protocol": "https",
                "reason": "Need GitHub API access for PR check"
            })),
        )
        .await;
    assert_eq!(st1, StatusCode::CREATED, "req1 failed: {req1}");
    let id1 = req1["request_id"].as_str().unwrap().to_owned();

    let (st2, req2) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "registry.npmjs.org",
                "port": 443,
                "protocol": "https",
                "reason": "Need package metadata"
            })),
        )
        .await;
    assert_eq!(st2, StatusCode::CREATED, "req2 failed: {req2}");
    let id2 = req2["request_id"].as_str().unwrap().to_owned();

    let (st, resp) = f
        .call(
            Method::POST,
            "/api/v1/human/approvals/batch-decide",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "ids": [id1, id2, "unknown_missing_id"],
                "decision": "approve",
                "reason": "Verified business need for release sprint",
                "ttl_minutes": 60,
                "item_kinds": {
                    id1.clone(): "egress_request",
                    id2.clone(): "egress_request"
                }
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "batch-decide failed: {resp}");
    assert_eq!(resp["succeeded"].as_array().unwrap().len(), 2);
    assert_eq!(resp["failed"].as_array().unwrap().len(), 1);
    assert_eq!(resp["ttl_minutes"], 60);
    assert!(resp["batch_audit_event_id"].as_str().is_some());
    assert!(resp["batch_audit_hash"].as_str().is_some());

    // Verify 1 audit entry per approved item + 1 batch summary entry in SQLite
    let per_item = f
        .store
        .events(&EventQuery {
            kind: Some("m321.egress.temp_grant".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(per_item.len(), 2);
    let batch_ev = f
        .store
        .events(&EventQuery {
            kind: Some("m321.approvals.batch_decided".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(batch_ev.len(), 1);
}

// ============================================================================
// 2. LEV-09: Inline Model Toggle + Audit + Default Model Protection
// ============================================================================

#[tokio::test]
async fn m321_policies_models_toggle_inline_audit_and_default_protection() {
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    // Personal user -> 403
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/policies/models/toggle",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "policy_id": "default",
                "provider_id": "vllm-internal",
                "model_id": "qwen2.5-coder-32b",
                "allowed": true
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Restricting default model without fallback -> 409 Conflict
    let (st, err_body) = f
        .call(
            Method::POST,
            "/api/v1/human/policies/models/toggle",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "policy_id": "default",
                "model_id": "astra-6.3",
                "allowed": false
            })),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT, "expected 409, got {err_body}");
    assert_eq!(err_body["error"]["code"], "default_model_protected");

    // Allow new vLLM model and set as default atomically
    let (st, ok_body) = f
        .call(
            Method::POST,
            "/api/v1/human/policies/models/toggle",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "policy_id": "default",
                "provider_id": "vllm-internal",
                "model_id": "qwen2.5-coder-32b",
                "allowed": true,
                "set_as_default": true
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "toggle allow failed: {ok_body}");
    assert_eq!(ok_body["allowed"], true);
    assert_eq!(ok_body["is_default"], true);
    assert_eq!(ok_body["policy"]["default_model_id"], "qwen2.5-coder-32b");
    assert!(ok_body["audit_event_id"].as_str().is_some());

    // Now restrict qwen2.5-coder-32b WITH fallback to astra-6.3 -> 200 OK
    let (st, fb_body) = f
        .call(
            Method::POST,
            "/api/v1/human/policies/models/toggle",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "policy_id": "default",
                "model_id": "qwen2.5-coder-32b",
                "allowed": false,
                "fallback_default_model_id": "astra-6.3"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "toggle fallback failed: {fb_body}");
    assert_eq!(fb_body["allowed"], false);
    assert_eq!(fb_body["policy"]["default_model_id"], "astra-6.3");
}

// ============================================================================
// 3. LEV-21: Strict Personal Mode Isolation (Zero Cross-User Leakage!)
// ============================================================================

#[tokio::test]
async fn m321_me_requests_and_blocks_strict_personal_isolation_and_ssrf_guard() {
    let f = M321Fixture::new();
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;
    let bob_ctx = f.context_for(&f.bob_token, "personal").await;

    // SSRF guard: personal egress request to AWS metadata IP MUST be rejected 400!
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "169.254.169.254",
                "port": 80,
                "protocol": "http",
                "reason": "Metadata SSRF probe"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Seed one blocked egress event for Alice's session and one for Bob's session
    let mut ev_alice = Event::new("network.egress.denied");
    ev_alice.session_id = Some("ws-alice-001".into());
    ev_alice.data = json!({
        "session_id": "ws-alice-001",
        "host": "alice-secret-api.example.org",
        "port": 443,
        "protocol": "https",
        "outcome": "deny",
        "reason": "default_deny"
    });
    f.store.append(ev_alice).unwrap();

    let mut ev_bob = Event::new("network.egress.denied");
    ev_bob.session_id = Some("ws-bob-001".into());
    ev_bob.data = json!({
        "session_id": "ws-bob-001",
        "host": "bob-private-api.example.org",
        "port": 443,
        "protocol": "https",
        "outcome": "deny",
        "reason": "default_deny"
    });
    f.store.append(ev_bob).unwrap();

    // Alice & Bob each create their own unlock request
    let (st_a, _) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "alice-secret-api.example.org",
                "port": 443,
                "protocol": "https",
                "workspace_id": "ws-alice-001",
                "reason": "Alice needs partner API"
            })),
        )
        .await;
    assert_eq!(st_a, StatusCode::CREATED);

    let (st_b, _) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.bob_token,
            Some(&bob_ctx),
            None,
            Some(json!({
                "host": "bob-private-api.example.org",
                "port": 443,
                "protocol": "https",
                "workspace_id": "ws-bob-001",
                "reason": "Bob needs private API"
            })),
        )
        .await;
    assert_eq!(st_b, StatusCode::CREATED);

    // Alice MUST ONLY see Alice's block & Alice's request — ZERO Bob leakage!
    let (st, alice_view) = f
        .call(
            Method::GET,
            "/api/v1/human/me/requests-and-blocks",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "alice me view failed: {alice_view}");
    let alice_dump = serde_json::to_string(&alice_view).unwrap();
    assert!(alice_dump.contains("alice-secret-api.example.org"));
    assert!(
        !alice_dump.contains("bob-private-api.example.org"),
        "STRICT ISOLATION VIOLATION: Alice saw Bob's data: {alice_dump}"
    );
    assert_eq!(alice_view["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(alice_view["requests"].as_array().unwrap().len(), 1);

    // Bob MUST ONLY see Bob's block & Bob's request — ZERO Alice leakage!
    let (st, bob_view) = f
        .call(
            Method::GET,
            "/api/v1/human/me/requests-and-blocks",
            &f.bob_token,
            Some(&bob_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let bob_dump = serde_json::to_string(&bob_view).unwrap();
    assert!(bob_dump.contains("bob-private-api.example.org"));
    assert!(
        !bob_dump.contains("alice-secret-api.example.org"),
        "STRICT ISOLATION VIOLATION: Bob saw Alice's data: {bob_dump}"
    );
}

// ============================================================================
// 4. LEV-21: Atomic Emergency Contain — MFA Step-Up 428 -> 200 + Audit
// ============================================================================

#[tokio::test]
async fn m321_emergency_contain_mfa_step_up_428_to_200_and_audit() {
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    let payload = json!({
        "target_kind": "workspace",
        "target_id": "ws-compromised-42",
        "reason": "Active exfiltration alert on workspace",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    });

    // 1. Personal user -> 403 Forbidden (checked BEFORE MFA)
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(payload.clone()),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Admin WITHOUT MFA step-up -> 428 Precondition Required (mfa_step_up_required)
    let (st, mfa_err) = f
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(payload.clone()),
        )
        .await;
    assert_eq!(
        st,
        StatusCode::PRECONDITION_REQUIRED,
        "expected 428, got {mfa_err}"
    );
    assert_eq!(mfa_err["error"], "mfa_step_up_required");
    assert_eq!(mfa_err["expires_in_secs"], 0);
    assert!(mfa_err["step_up_url"].as_str().is_some());

    // 3. Admin with FORGED step-up token -> still 428!
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            &f.admin_token,
            Some(&admin_ctx),
            Some("forged-client-header-token"),
            Some(payload.clone()),
        )
        .await;
    assert_eq!(st, StatusCode::PRECONDITION_REQUIRED);

    // 4. Step-up with WRONG credential -> 403
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/auth/step-up",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "method": "reauth_credential",
                "confirm_credential": "wrong-token"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 5. Real server-verified step-up -> 200 OK with bound step_up_token
    let (st, step_up_resp) = f
        .call(
            Method::POST,
            "/api/v1/human/auth/step-up",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "method": "reauth_credential",
                "confirm_credential": f.admin_token.clone()
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "step-up failed: {step_up_resp}");
    let step_up_token = step_up_resp["step_up_token"].as_str().unwrap().to_owned();

    // 6. Admin WITH fresh server-verified MFA step-up -> 200 OK + audit!
    let (st, contain_resp) = f
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            &f.admin_token,
            Some(&admin_ctx),
            Some(&step_up_token),
            Some(payload),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "contain failed: {contain_resp}");
    assert_eq!(contain_resp["kill_switch_active"], true);
    assert_eq!(contain_resp["workspace_cut"], true);
    assert_eq!(contain_resp["sessions_cut"], true);
    assert_eq!(contain_resp["egress_revoked"], true);
    assert!(contain_resp["audit_event_id"].as_str().is_some());
    assert!(contain_resp["audit_hash"].as_str().is_some());

    let audited = f
        .store
        .events(&EventQuery {
            kind: Some("m321.emergency.contain".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(audited.len(), 1);
}

// ============================================================================
// 5. LEV-18: Multi-App Emergency Revoke — MFA 428 + confirm_subject + Audit
// ============================================================================

#[tokio::test]
async fn m321_suite_emergency_revoke_mfa_428_confirm_subject_and_audit() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let _env_guard = EnvGuard::set(&[
        ("OVPT_SUITE_AIFM_URL", None),
        ("OVPT_SUITE_DAM_URL", None),
        ("OVPT_SUITE_HECTOR_URL", None),
        ("OVPT_SUITE_SCRIBE_URL", None),
        ("OVPT_SUITE_UNLEASH_URL", None),
    ]);
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    // 1. Personal user -> 403 Forbidden
    let (st, _) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/emergency-revoke",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "target_subject": "bob@corp.example",
                "confirm_subject": "bob@corp.example",
                "reason": "Unauthorized revoke attempt"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // 2. Admin WITHOUT MFA -> 428 mfa_step_up_required
    let (st, err) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/emergency-revoke",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "target_subject": "bob@corp.example",
                "confirm_subject": "bob@corp.example",
                "reason": "Immediate offboarding incident"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(err["error"], "mfa_step_up_required");

    // 3. Perform valid MFA step-up
    let (st, su) = f
        .call(
            Method::POST,
            "/api/v1/human/auth/step-up",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "method": "reauth_credential",
                "confirm_credential": f.admin_token.clone()
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let step_up_token = su["step_up_token"].as_str().unwrap().to_owned();

    // 4. Mismatched confirm_subject -> 400 confirm_subject_mismatch
    let (st, mismatch) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/emergency-revoke",
            &f.admin_token,
            Some(&admin_ctx),
            Some(&step_up_token),
            Some(json!({
                "target_subject": "bob@corp.example",
                "confirm_subject": "alice@corp.example",
                "reason": "Immediate offboarding incident"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "got {mismatch}");
    assert_eq!(mismatch["error"]["code"], "confirm_subject_mismatch");

    // 5. Exact confirm_subject + valid reason + MFA -> 200 OK + consolidated receipt + audit!
    let (st, ok) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/emergency-revoke",
            &f.admin_token,
            Some(&admin_ctx),
            Some(&step_up_token),
            Some(json!({
                "target_subject": "bob@corp.example",
                "confirm_subject": "bob@corp.example",
                "reason": "Immediate offboarding due to compromised workstation"
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK, "emergency-revoke failed: {ok}");
    assert!(
        ok["revocation_receipt_id"]
            .as_str()
            .unwrap()
            .starts_with("rev_")
    );
    assert_eq!(ok["target_subject"], "bob@corp.example");
    assert!(ok["audit_event_id"].as_str().is_some());
    assert!(ok["audit_hash"].as_str().is_some());
    let results = ok["results"].as_array().unwrap();
    assert!(
        results
            .iter()
            .any(|r| r["app"] == "ai-guard" && r["status"] == "revoked")
    );
    assert!(
        results.iter().any(|r| r["app"] == "aifm"
            && r["status"] == "skipped"
            && r["detail"] == "peer_not_configured"),
        "Unconfigured peers must report status=skipped: {results:?}"
    );

    let audited = f
        .store
        .events(&EventQuery {
            kind: Some("m321.suite.emergency_revoke".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(audited.len(), 1);
}

// ============================================================================
// 6. LEV-04: Suite Pending Summary, Approvals Feed & Anti-SSRF Allowlist
// ============================================================================

#[tokio::test]
async fn m321_suite_pending_summary_and_approvals_feed_ssrf_allowlist() {
    // Anti-SSRF & lane isolation unit assertions
    let allowlist = vec![
        "aifm.cloud.corp.test".to_owned(),
        "aifm.airgap.corp.test".to_owned(),
        "169.254.169.254".to_owned(), // Even if misconfigured in allowlist, metadata IP MUST be blocked!
    ];
    assert_eq!(
        validate_suite_peer_url(
            "http://169.254.169.254/latest/meta-data",
            "aifm",
            "cloud",
            false,
            &allowlist
        ),
        Err("ssrf_metadata_or_unroutable_ip")
    );
    assert_eq!(
        validate_suite_peer_url(
            "http://[fd00:ec2::254]/",
            "aifm",
            "cloud",
            false,
            &allowlist
        ),
        Err("ssrf_metadata_or_unroutable_ip")
    );
    assert_eq!(
        validate_suite_peer_url(
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "aifm",
            "cloud",
            false,
            &[
                "::ffff:169.254.169.254".into(),
                "[::ffff:169.254.169.254]".into()
            ],
        ),
        Err("ssrf_metadata_or_unroutable_ip")
    );
    assert_eq!(
        validate_suite_peer_url("file:///etc/passwd", "aifm", "cloud", false, &allowlist),
        Err("forbidden_scheme")
    );
    assert_eq!(
        validate_suite_peer_url(
            "https://user:pass@aifm.cloud.corp.test",
            "aifm",
            "cloud",
            false,
            &allowlist
        ),
        Err("userinfo_forbidden")
    );
    assert_eq!(
        validate_suite_peer_url(
            "https://ops.demo.ovpt.ai",
            "ops-console",
            "cloud",
            true,
            &["ops.demo.ovpt.ai".into()]
        ),
        Err("ops_console_forbidden_in_demo")
    );
    assert_eq!(
        validate_suite_peer_url(
            "https://aifm.cloud.corp.test",
            "aifm",
            "airgap",
            false,
            &allowlist
        ),
        Err("airgap_cross_lane_forbidden")
    );
    assert_eq!(
        validate_suite_peer_url(
            "https://evil.attacker.invalid",
            "aifm",
            "cloud",
            false,
            &allowlist
        ),
        Err("host_not_in_allowlist")
    );
    assert!(
        validate_suite_peer_url(
            "https://aifm.cloud.corp.test",
            "aifm",
            "cloud",
            false,
            &allowlist
        )
        .is_ok()
    );
    assert!(
        validate_suite_peer_url(
            "https://aifm.airgap.corp.test",
            "aifm",
            "airgap",
            false,
            &allowlist
        )
        .is_ok()
    );

    // HTTP pending-summary & approvals-feed tests
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    let (st_req, _) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "pypi.org",
                "port": 443,
                "protocol": "https",
                "reason": "Install internal wheel"
            })),
        )
        .await;
    assert_eq!(st_req, StatusCode::CREATED);

    let (st, summary) = f
        .call(
            Method::GET,
            "/api/v1/human/suite/pending-summary",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "pending-summary failed: {summary}");
    assert_eq!(summary["app"], "ai-guard");
    assert_eq!(summary["total_pending"], 1);
    assert!(summary["buckets"].is_array());
    assert!(summary["generated_at"].as_str().is_some());

    let (st, feed) = f
        .call(
            Method::GET,
            "/api/v1/human/suite/approvals-feed",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "approvals-feed failed: {feed}");
    assert_eq!(feed["total_pending"], 1);
    assert_eq!(feed["items"].as_array().unwrap().len(), 1);
}

fn pending_egress_titles(body: &Value) -> Vec<String> {
    body["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item["kind"] == "egress_request")
        .filter_map(|item| item["title"].as_str().map(str::to_owned))
        .collect()
}

fn pending_egress_actors(body: &Value) -> Vec<String> {
    body["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item["kind"] == "egress_request")
        .filter_map(|item| item["actor"].as_str().map(str::to_owned))
        .collect()
}

async fn assert_approver_and_admin_pending_egress_visibility(
    f: &M321Fixture,
    approver_admin_ctx: &str,
    admin_ctx: &str,
) {
    for path in [
        "/api/v1/human/suite/pending-summary",
        "/api/v1/human/suite/approvals-feed",
    ] {
        let (st, body) = f
            .call(
                Method::GET,
                path,
                &f.approver_token,
                Some(approver_admin_ctx),
                None,
                None,
            )
            .await;
        assert_eq!(st, StatusCode::OK, "{path} approve-launch: {body}");
        let titles = pending_egress_titles(&body);
        let actors = pending_egress_actors(&body);
        assert!(
            titles.iter().any(|title| title.contains("docs.rs")),
            "{path} must keep the ApproveLaunch caller's own pending request: {body}"
        );
        assert!(
            !titles.iter().any(|title| title.contains("crates.io")),
            "{path} leaked another principal's pending egress destination: {body}"
        );
        assert!(
            !actors.iter().any(|actor| actor.contains("Alice")),
            "{path} leaked another principal's owner identity: {body}"
        );
        assert!(
            !body
                .to_string()
                .contains("22222222-2222-4222-8222-222222222222"),
            "{path} leaked another principal's account id: {body}"
        );
        assert!(
            !body.to_string().contains("ws-alice-001"),
            "{path} leaked another principal's workspace id: {body}"
        );

        let (st_admin, admin_body) = f
            .call(
                Method::GET,
                path,
                &f.admin_token,
                Some(admin_ctx),
                None,
                None,
            )
            .await;
        assert_eq!(st_admin, StatusCode::OK, "{path} admin: {admin_body}");
        assert!(
            pending_egress_titles(&admin_body)
                .iter()
                .any(|title| title.contains("crates.io")),
            "{path} tenant reviewer must still see Alice's pending request: {admin_body}"
        );
    }
}

#[tokio::test]
async fn m321_approve_launch_only_cannot_read_other_principals_pending_egress() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let _env_guard = EnvGuard::set(&[
        ("OVPT_SUITE_AIFM_URL", None),
        ("OVPT_SUITE_DAM_URL", None),
        ("OVPT_SUITE_HECTOR_URL", None),
        ("OVPT_SUITE_UNLEASH_URL", None),
    ]);
    let f = M321Fixture::new();
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;
    let approver_admin_ctx = f.context_for(&f.approver_token, "administration").await;
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;

    let (st_req, created) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(json!({
                "host": "crates.io",
                "port": 443,
                "protocol": "https",
                "workspace_id": "ws-alice-001",
                "reason": "Fetch crate metadata"
            })),
        )
        .await;
    assert_eq!(
        st_req,
        StatusCode::CREATED,
        "alice egress request: {created}"
    );

    let (st_own, own_created) = f
        .call(
            Method::POST,
            "/api/v1/human/me/egress-request",
            &f.approver_token,
            Some(&approver_admin_ctx),
            None,
            Some(json!({
                "host": "docs.rs",
                "port": 443,
                "protocol": "https",
                "reason": "Read crate documentation"
            })),
        )
        .await;
    assert_eq!(
        st_own,
        StatusCode::CREATED,
        "approver own egress request: {own_created}"
    );

    assert_approver_and_admin_pending_egress_visibility(&f, &approver_admin_ctx, &admin_ctx).await;
}

// ============================================================================
// 7. LEV-18: Idempotent Suite Provisioning & IdP Mapping Preview
// ============================================================================

#[tokio::test]
async fn m321_suite_provision_workspace_idempotent_and_idp_mapping_preview() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let _env_guard = EnvGuard::set(&[
        ("OVPT_SUITE_AIFM_URL", None),
        ("OVPT_SUITE_DAM_URL", None),
        ("OVPT_SUITE_HECTOR_URL", None),
        ("OVPT_SUITE_UNLEASH_URL", None),
    ]);
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let idem = Uuid::new_v4().to_string();

    let payload = json!({
        "slug": "projet-finance-2026",
        "display_name": "Projet Finance 2026",
        "idp_group": "ovpt-ws-projet-finance-2026",
        "security_profile": "strict",
        "apps": ["aifm", "dam", "hector", "ai-guard", "unleash"],
        "idempotency_key": idem
    });

    let (st1, r1) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/provision-workspace",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(payload.clone()),
        )
        .await;
    assert_eq!(st1, StatusCode::OK, "provision 1 failed: {r1}");
    assert_eq!(r1["replayed"], false);
    let r1_results = r1["results"].as_array().unwrap();
    assert_eq!(r1_results.len(), 5);
    assert!(
        r1_results
            .iter()
            .any(|r| r["app"] == "ai-guard" && r["status"] == "created"),
        "ai-guard local workspace must be created: {r1_results:?}"
    );
    for unconfigured in ["aifm", "dam", "hector", "unleash"] {
        assert!(
            r1_results.iter().any(|r| {
                r["app"] == unconfigured
                    && r["status"] == "skipped"
                    && r["detail"] == "peer_not_configured"
            }),
            "Unconfigured peer {unconfigured} MUST report skipped (never fabricated created): {r1_results:?}"
        );
    }

    // Exact replay with same idempotency_key -> same receipt_id, replayed=true
    let (st2, r2) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/provision-workspace",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(payload),
        )
        .await;
    assert_eq!(st2, StatusCode::OK, "provision replay failed: {r2}");
    assert_eq!(r2["replayed"], true);
    assert_eq!(r2["receipt_id"], r1["receipt_id"]);

    // IdP mapping preview
    let (st, preview) = f
        .call(
            Method::GET,
            "/api/v1/human/suite/idp-mapping-preview?group=ovpt-ws-finance&role=org-admin",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "idp preview failed: {preview}");
    assert_eq!(preview["resolved_workspace_slug"], "finance");
    assert_eq!(preview["suite_projections"].as_array().unwrap().len(), 5);
}

// ============================================================================
// 8. LEV-21: Journal & Usage Server-Side Filtered Search + Export
// ============================================================================

#[tokio::test]
async fn m321_journal_and_usage_server_search_and_export() {
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;

    let mut ev_allow = Event::new("fixture.action");
    ev_allow.session_id = Some("ws-alice-001".into());
    ev_allow.decision = Some(Decision::new(Outcome::Allow, "rule-allow", "allowed"));
    f.store.append(ev_allow).unwrap();

    let mut ev_deny = Event::new("fixture.blocked_egress");
    ev_deny.session_id = Some("ws-bob-001".into());
    ev_deny.decision = Some(Decision::new(Outcome::Deny, "rule-deny", "blocked host"));
    f.store.append(ev_deny).unwrap();

    // Server-filtered events query (`decision=deny&q=blocked_egress`)
    let (st, events_resp) = f
        .call(
            Method::GET,
            "/api/v1/human/events?decision=deny&q=blocked_egress",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "filtered events failed: {events_resp}");
    let items = events_resp["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["metadata"]["kind"], "fixture.blocked_egress");

    // Invalid timestamp rejected fail-closed with 400
    let (st, _) = f
        .call(
            Method::GET,
            "/api/v1/human/events?from_ts=not-a-timestamp",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Usage export JSON + CSV (canonical M321 schema)
    let (st, json_exp) = f
        .call(
            Method::GET,
            "/api/v1/human/admin/usage/export?period=30d&ws=finance&format=json",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "usage export json failed: {json_exp}");
    assert_eq!(json_exp["product"], "ai-guard");
    assert_eq!(json_exp["period"], "30d");
    assert_eq!(json_exp["workspace"], "finance");
    assert!(json_exp["exported_at"].as_str().is_some());

    let (st, csv_exp) = f
        .call(
            Method::GET,
            "/api/v1/human/admin/usage/export?period=7d&format=csv",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            None,
        )
        .await;
    assert_eq!(st, StatusCode::OK, "usage export csv failed: {csv_exp}");
    assert!(
        csv_exp
            .as_str()
            .unwrap()
            .starts_with("product,period,workspace,")
    );
}

// ============================================================================
// 9. B-01: Dashboard Proxy -> Gateway End-to-End X-AIGuard-Step-Up Forwarding
// ============================================================================

#[tokio::test]
async fn m321_dashboard_proxy_forwards_x_aiguard_step_up_header_end_to_end() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let _env_guard = EnvGuard::set(&[
        ("OVPT_SUITE_AIFM_URL", None),
        ("OVPT_SUITE_DAM_URL", None),
        ("OVPT_SUITE_HECTOR_URL", None),
        ("OVPT_SUITE_SCRIBE_URL", None),
        ("OVPT_SUITE_UNLEASH_URL", None),
    ]);
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;

    // Bind real upstream gateway on ephemeral loopback port
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upstream_router = f.router.clone();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, upstream_router).await;
    });

    let front_dir = tempfile::tempdir().unwrap();
    let proxy = dashboard_router_with_human_mode(
        &format!("http://{addr}"),
        None,
        front_dir.path().to_path_buf(),
        None,
        true,
    )
    .unwrap();

    let call_proxy = |router: Router,
                      path: &'static str,
                      bearer: String,
                      ctx: String,
                      step_up: Option<String>,
                      body: Value| async move {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(path)
            .header("authorization", format!("Bearer {bearer}"))
            .header("x-aiguard-context", ctx)
            .header("content-type", "application/json");
        if let Some(su) = step_up {
            builder = builder.header("X-AIGuard-Step-Up", su);
        }
        let req = builder
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap();
        let resp = router.oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, parsed)
    };

    // 1. Obtain step-up token through dashboard proxy
    let (st_su, su_resp) = call_proxy(
        proxy.clone(),
        "/api/v1/human/auth/step-up",
        f.admin_token.clone(),
        admin_ctx.clone(),
        None,
        json!({
            "method": "reauth_credential",
            "confirm_credential": f.admin_token.clone()
        }),
    )
    .await;
    assert_eq!(st_su, StatusCode::OK, "proxy step-up failed: {su_resp}");
    let step_up_token = su_resp["step_up_token"].as_str().unwrap().to_owned();

    // 2. emergency/contain WITHOUT X-AIGuard-Step-Up -> 428
    let contain_payload = json!({
        "target_kind": "workspace",
        "target_id": "ws-proxy-test",
        "reason": "Proxy forwarding verification test",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    });
    let (st_428, _) = call_proxy(
        proxy.clone(),
        "/api/v1/human/emergency/contain",
        f.admin_token.clone(),
        admin_ctx.clone(),
        None,
        contain_payload.clone(),
    )
    .await;
    assert_eq!(st_428, StatusCode::PRECONDITION_REQUIRED);

    // 3. emergency/contain WITH X-AIGuard-Step-Up -> forwarded by dashboard_proxy -> 200 OK
    let (st_200, ok_contain) = call_proxy(
        proxy.clone(),
        "/api/v1/human/emergency/contain",
        f.admin_token.clone(),
        admin_ctx.clone(),
        Some(step_up_token.clone()),
        contain_payload,
    )
    .await;
    assert_eq!(
        st_200,
        StatusCode::OK,
        "proxy contain with X-AIGuard-Step-Up failed: {ok_contain}"
    );
    assert_eq!(ok_contain["kill_switch_active"], true);

    // 4. suite/emergency-revoke WITH X-AIGuard-Step-Up -> forwarded by dashboard_proxy -> 200 OK
    let (st_rev, ok_rev) = call_proxy(
        proxy.clone(),
        "/api/v1/human/suite/emergency-revoke",
        f.admin_token.clone(),
        admin_ctx.clone(),
        Some(step_up_token),
        json!({
            "target_subject": "bob@corp.example",
            "confirm_subject": "bob@corp.example",
            "reason": "Proxy step-up revoke verification"
        }),
    )
    .await;
    assert_eq!(
        st_rev,
        StatusCode::OK,
        "proxy emergency-revoke failed: {ok_rev}"
    );
    assert!(
        ok_rev["revocation_receipt_id"]
            .as_str()
            .unwrap()
            .starts_with("rev_")
    );

    server.abort();
}

// ============================================================================
// 10. B-07: Real HTTP Fan-Out for Provision & Emergency-Revoke + Bridge Token
// ============================================================================

#[tokio::test]
async fn m321_suite_real_http_fanout_provision_and_emergency_revoke_with_bridge_token() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;

    type RecordedPeerCall = (Option<String>, Option<String>, Value);

    #[derive(Clone, Default)]
    struct RecordedPeerCalls {
        provision_calls: Arc<StdMutex<Vec<RecordedPeerCall>>>,
        revoke_calls: Arc<StdMutex<Vec<RecordedPeerCall>>>,
    }

    let recorded = RecordedPeerCalls::default();
    let rec_prov = recorded.provision_calls.clone();
    let rec_rev = recorded.revoke_calls.clone();

    let mock_peer = Router::new()
        .route(
            "/api/v1/console/suite/workspaces/provision",
            post(move |headers: HeaderMap, AxumJson(body): AxumJson<Value>| {
                let rec = rec_prov.clone();
                async move {
                    let bt = headers
                        .get("x-ovpt-suite-bridge-token")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let actor = headers
                        .get("x-ovpt-actor-sub")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    rec.lock().unwrap().push((bt, actor, body));
                    AxumJson(json!({
                        "status": "created",
                        "resource_id": "aifm-ws-real-01",
                        "deep_link": "/workspaces/real-fanout"
                    }))
                }
            }),
        )
        .route(
            "/v1/suite/workspaces/provision",
            post({
                let rec_hector = recorded.provision_calls.clone();
                move |headers: HeaderMap, AxumJson(body): AxumJson<Value>| {
                    let rec = rec_hector.clone();
                    async move {
                        let bt = headers
                            .get("x-ovpt-suite-bridge-token")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        let actor = headers
                            .get("x-ovpt-actor-sub")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        rec.lock().unwrap().push((bt, actor, body));
                        AxumJson(json!({
                            "status": "created",
                            "resource_id": "hector-ws-real-01",
                            "deep_link": "/missions?ws=real-fanout"
                        }))
                    }
                }
            }),
        )
        .route(
            "/api/v1/console/suite/emergency-revoke",
            post(move |headers: HeaderMap, AxumJson(body): AxumJson<Value>| {
                let rec = rec_rev.clone();
                async move {
                    let bt = headers
                        .get("x-ovpt-suite-bridge-token")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let actor = headers
                        .get("x-ovpt-actor-sub")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    rec.lock().unwrap().push((bt, actor, body));
                    AxumJson(json!({ "status": "revoked" }))
                }
            }),
        );

    let peer_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let peer_addr = peer_listener.local_addr().unwrap();
    let peer_base = format!("http://{peer_addr}");
    let peer_host_port = format!("127.0.0.1:{}", peer_addr.port());
    let peer_server = tokio::spawn(async move {
        let _ = axum::serve(peer_listener, mock_peer).await;
    });

    let bridge_secret = "m321-test-bridge-token-99";
    let _env_guard = EnvGuard::set(&[
        ("OVPT_SUITE_LANE", Some("cloud")),
        ("OVPT_SUITE_PUBLIC_DEMO", Some("false")),
        ("OVPT_SUITE_PEER_ALLOWLIST", Some(&peer_host_port)),
        ("OVPT_SUITE_BRIDGE_TOKEN", Some(bridge_secret)),
        ("OVPT_SUITE_AIFM_URL", Some(&peer_base)),
        ("OVPT_SUITE_DAM_URL", None),
        ("OVPT_SUITE_HECTOR_URL", Some(&peer_base)),
        ("OVPT_SUITE_SCRIBE_URL", None),
        ("OVPT_SUITE_UNLEASH_URL", None),
    ]);

    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;

    // 1. Provision workspace -> real HTTP POST to AIFM & Hector (/v1/suite/workspaces/provision), skipped for DAM
    let (st_p, prov_resp) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/provision-workspace",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "slug": "real-fanout",
                "display_name": "Real Fanout Workspace",
                "idp_group": "ovpt-ws-real-fanout",
                "security_profile": "strict",
                "apps": ["ai-guard", "aifm", "hector", "dam"],
                "idempotency_key": Uuid::new_v4().to_string()
            })),
        )
        .await;
    assert_eq!(
        st_p,
        StatusCode::OK,
        "real fanout provision failed: {prov_resp}"
    );
    let prov_results = prov_resp["results"].as_array().unwrap();
    assert!(prov_results.iter().any(|r| {
        r["app"] == "aifm" && r["status"] == "created" && r["resource_id"] == "aifm-ws-real-01"
    }));
    assert!(prov_results.iter().any(|r| {
        r["app"] == "hector" && r["status"] == "created" && r["resource_id"] == "hector-ws-real-01"
    }));
    assert!(prov_results.iter().any(|r| {
        r["app"] == "dam" && r["status"] == "skipped" && r["detail"] == "peer_not_configured"
    }));
    {
        let calls = recorded.provision_calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        for call in calls.iter() {
            assert_eq!(call.0.as_deref(), Some(bridge_secret));
            assert!(call.1.as_deref().is_some_and(|s| s.starts_with("local:")));
            assert_eq!(call.2["slug"], "real-fanout");
            assert_eq!(call.2["display_name"], "Real Fanout Workspace");
            assert!(
                call.2.get("name").is_none(),
                "R-02: provision payload must NOT include legacy 'name' key: {:?}",
                call.2
            );
        }
    }

    // 2. Step-up + emergency-revoke -> real HTTP POST to AIFM canonical route + canonical payload
    let (st_su, su) = f
        .call(
            Method::POST,
            "/api/v1/human/auth/step-up",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(json!({
                "method": "reauth_credential",
                "confirm_credential": f.admin_token.clone()
            })),
        )
        .await;
    assert_eq!(st_su, StatusCode::OK);
    let step_up_token = su["step_up_token"].as_str().unwrap().to_owned();

    let (st_r, rev_resp) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/emergency-revoke",
            &f.admin_token,
            Some(&admin_ctx),
            Some(&step_up_token),
            Some(json!({
                "target_subject": "compromised@ovpt.ai",
                "confirm_subject": "compromised@ovpt.ai",
                "reason": "Confirmed compromise incident"
            })),
        )
        .await;
    assert_eq!(
        st_r,
        StatusCode::OK,
        "real fanout revoke failed: {rev_resp}"
    );
    let rev_results = rev_resp["results"].as_array().unwrap();
    assert!(
        rev_results
            .iter()
            .any(|r| r["app"] == "aifm" && r["status"] == "revoked")
    );
    assert!(
        rev_results
            .iter()
            .any(|r| r["app"] == "dam" && r["status"] == "skipped")
    );
    {
        let calls = recorded.revoke_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0.as_deref(), Some(bridge_secret));
        assert!(
            calls[0]
                .1
                .as_deref()
                .is_some_and(|s| s.starts_with("local:"))
        );
        assert_eq!(calls[0].2["subject"], "compromised@ovpt.ai");
        assert!(
            calls[0].2.get("target_subject").is_none(),
            "R-03: emergency-revoke fan-out must NOT emit duplicate target_subject key: {:?}",
            calls[0].2
        );
        assert_eq!(calls[0].2["confirm_subject"], "compromised@ovpt.ai");
        assert_eq!(calls[0].2["reason"], "Confirmed compromise incident");
        assert!(
            calls[0].2["revocation_receipt_id"]
                .as_str()
                .unwrap()
                .starts_with("rev_")
        );
        assert!(calls[0].2["correlation_id"].as_str().is_some());
    }

    peer_server.abort();
}

// ============================================================================
// 11. B-07: POST /api/v1/human/suite/skills/sync Receiver (Bridge Token & Admin)
// ============================================================================

#[tokio::test]
async fn m321_suite_skills_sync_bridge_token_and_admin_session_audit() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let f = M321Fixture::new();
    let admin_ctx = f.context_for(&f.admin_token, "administration").await;
    let alice_ctx = f.context_for(&f.alice_token, "personal").await;

    let payload = json!({
        "skill_slug": "compliance-audit-v2",
        "version": "2.1.0",
        "source_app": "aifm",
        "workspace_id": "ws-finance",
        "manifest": { "entrypoint": "run.py" }
    });

    // 1. Bridge token header when OVPT_SUITE_BRIDGE_TOKEN is NOT set -> fail-closed 401
    {
        let _unset = EnvGuard::set(&[("OVPT_SUITE_BRIDGE_TOKEN", None)]);
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/human/suite/skills/sync")
            .header("content-type", "application/json")
            .header("x-ovpt-suite-bridge-token", "any-token")
            .header("x-ovpt-actor-sub", "aifm-operator@ovpt.ai")
            .body(Body::from(serde_json::to_vec(&payload).unwrap()))
            .unwrap();
        let resp = f.router.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    // 2. Wrong bridge token when env IS set -> fail-closed 401
    let bridge_secret = "m321-skills-sync-bridge-secret";
    let _env_guard = EnvGuard::set(&[("OVPT_SUITE_BRIDGE_TOKEN", Some(bridge_secret))]);
    {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/human/suite/skills/sync")
            .header("content-type", "application/json")
            .header("x-ovpt-suite-bridge-token", "wrong-secret")
            .body(Body::from(serde_json::to_vec(&payload).unwrap()))
            .unwrap();
        let resp = f.router.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    // 3. Valid X-OVPT-Suite-Bridge-Token + X-OVPT-Actor-Sub -> 200 OK + hash-chained audit
    {
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/human/suite/skills/sync")
            .header("content-type", "application/json")
            .header("x-ovpt-suite-bridge-token", bridge_secret)
            .header("x-ovpt-actor-sub", "aifm-operator@ovpt.ai")
            .body(Body::from(serde_json::to_vec(&payload).unwrap()))
            .unwrap();
        let resp = f.router.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["status"], "synced");
        assert_eq!(body["skill_slug"], "compliance-audit-v2");
        assert_eq!(body["actor_sub"], "aifm-operator@ovpt.ai");
        assert!(body["audit_event_id"].as_str().is_some());
        assert!(body["audit_hash"].as_str().is_some());
    }

    // 4. Personal human session -> 403 Forbidden
    let (st_p, _) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/skills/sync",
            &f.alice_token,
            Some(&alice_ctx),
            None,
            Some(payload.clone()),
        )
        .await;
    assert_eq!(st_p, StatusCode::FORBIDDEN);

    // 5. Admin human session -> 200 OK + audited
    let (st_a, body_a) = f
        .call(
            Method::POST,
            "/api/v1/human/suite/skills/sync",
            &f.admin_token,
            Some(&admin_ctx),
            None,
            Some(payload),
        )
        .await;
    assert_eq!(st_a, StatusCode::OK, "admin skills/sync failed: {body_a}");
    assert_eq!(body_a["status"], "synced");

    let audited = f
        .store
        .events(&EventQuery {
            kind: Some("m321.suite.skills_synced".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(audited.len(), 2);
}

// ============================================================================
// 12. R-01: Dashboard Proxy Relays X-OVPT-Suite-Bridge-Token (skills/sync & emergency-revoke)
// ============================================================================

#[tokio::test]
async fn m321_dashboard_proxy_relays_suite_bridge_token_for_skills_sync_and_emergency_revoke() {
    let _env_lock = SUITE_ENV_LOCK.lock().await;
    let bridge_secret = "m321-proxy-bridge-secret-42";
    let _env_guard = EnvGuard::set(&[("OVPT_SUITE_BRIDGE_TOKEN", Some(bridge_secret))]);
    let f = M321Fixture::new();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upstream_router = f.router.clone();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, upstream_router).await;
    });

    let front_dir = tempfile::tempdir().unwrap();
    let proxy = dashboard_router_with_human_mode(
        &format!("http://{addr}"),
        None,
        front_dir.path().to_path_buf(),
        None,
        true,
    )
    .unwrap();

    // 1. skills/sync via dashboard_proxy with WRONG bridge token (no Bearer, no context) -> 401
    let bad_sync = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/human/suite/skills/sync")
        .header("content-type", "application/json")
        .header("x-ovpt-suite-bridge-token", "wrong-bridge-secret")
        .header("x-ovpt-actor-sub", "aifm-admin@ovpt.ai")
        .body(Body::from(
            serde_json::to_vec(&json!({
                "skill_slug": "proxy-skill",
                "version": "1.2.3",
                "source_app": "aifm"
            }))
            .unwrap(),
        ))
        .unwrap();
    let resp_bad = proxy.clone().oneshot(bad_sync).await.unwrap();
    assert_eq!(resp_bad.status(), StatusCode::UNAUTHORIZED);

    // 2. skills/sync via dashboard_proxy with VALID bridge token (no Bearer, no context) -> 200 OK
    let ok_sync = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/human/suite/skills/sync")
        .header("content-type", "application/json")
        .header("x-ovpt-suite-bridge-token", bridge_secret)
        .header("x-ovpt-actor-sub", "aifm-admin@ovpt.ai")
        .body(Body::from(
            serde_json::to_vec(&json!({
                "skill_slug": "proxy-skill",
                "version": "1.2.3",
                "source_app": "aifm",
                "manifest": { "targets": ["unleash"] }
            }))
            .unwrap(),
        ))
        .unwrap();
    let resp_sync = proxy.clone().oneshot(ok_sync).await.unwrap();
    assert_eq!(resp_sync.status(), StatusCode::OK);
    let sync_body: Value =
        serde_json::from_slice(&to_bytes(resp_sync.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(sync_body["status"], "synced");
    assert_eq!(sync_body["actor_sub"], "aifm-admin@ovpt.ai");

    // 3. emergency-revoke via dashboard_proxy with VALID bridge token + `subject` field (no Bearer, no context) -> 200 OK
    let ok_revoke = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/human/suite/emergency-revoke")
        .header("content-type", "application/json")
        .header("x-ovpt-suite-bridge-token", bridge_secret)
        .header("x-ovpt-actor-sub", "aifm-secops@ovpt.ai")
        .body(Body::from(
            serde_json::to_vec(&json!({
                "subject": "leaked-user@ovpt.ai",
                "confirm_subject": "leaked-user@ovpt.ai",
                "reason": "S2S emergency revocation from AIFM",
                "revocation_receipt_id": "rev_from_aifm_001",
                "correlation_id": "corr-aifm-001"
            }))
            .unwrap(),
        ))
        .unwrap();
    let resp_rev = proxy.clone().oneshot(ok_revoke).await.unwrap();
    assert_eq!(resp_rev.status(), StatusCode::OK);
    let rev_body: Value =
        serde_json::from_slice(&to_bytes(resp_rev.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(rev_body["revocation_receipt_id"], "rev_from_aifm_001");
    assert_eq!(rev_body["target_subject"], "leaked-user@ovpt.ai");
    assert_eq!(rev_body["actor_sub"], "aifm-secops@ovpt.ai");
    assert_eq!(rev_body["correlation_id"], "corr-aifm-001");
    assert!(
        rev_body["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["app"] == "ai-guard" && r["status"] == "revoked")
    );

    // 4. pending-summary via dashboard_proxy with VALID bridge token (no Bearer) -> 200 OK
    let ok_pending = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/human/suite/pending-summary")
        .header("x-ovpt-suite-bridge-token", bridge_secret)
        .header("x-ovpt-actor-sub", "aifm-secops@ovpt.ai")
        .body(Body::empty())
        .unwrap();
    let resp_pend = proxy.clone().oneshot(ok_pending).await.unwrap();
    assert_eq!(resp_pend.status(), StatusCode::OK);

    server.abort();
}
