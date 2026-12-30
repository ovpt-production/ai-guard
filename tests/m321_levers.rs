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
    api::{GatewayState, TenantGateway, gateway_router, validate_suite_peer_url},
    audit::{EventQuery, Store},
    identity::*,
    model::{Decision, Event, Outcome},
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, sync::Arc};
use tower::ServiceExt;
use uuid::Uuid;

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
    _admin_principal: PrincipalRefV1,
    _alice_principal: PrincipalRefV1,
    _bob_principal: PrincipalRefV1,
}

impl M321Fixture {
    fn new() -> Self {
        let dir = support::private_tempdir();
        let store = open_migrated_store(&dir.path().join("tenant-m321.sqlite"), "tenant-m321");

        let admin_token = generate_local_credential().unwrap();
        let alice_token = generate_local_credential().unwrap();
        let bob_token = generate_local_credential().unwrap();

        let admin_principal = principal("11111111-1111-4111-8111-111111111111");
        let alice_principal = principal("22222222-2222-4222-8222-222222222222");
        let bob_principal = principal("33333333-3333-4333-8333-333333333333");

        let admin_caps: BTreeSet<HumanCapabilityV1> = HumanCapabilityV1::ALL.into_iter().collect();
        let personal_caps = BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::LaunchSession,
            HumanCapabilityV1::SendSessionMessage,
            HumanCapabilityV1::StopSession,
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
            _admin_principal: admin_principal,
            _alice_principal: alice_principal,
            _bob_principal: bob_principal,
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
        let json = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
            Value::String(String::from_utf8_lossy(&bytes).into_owned())
        });
        (status, json)
    }

    async fn context_for(&self, bearer: &str, mode: &str) -> String {
        let (st, id) = self
            .call(Method::GET, "/api/v1/human/identity", bearer, None, None, None)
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
    assert_eq!(st, StatusCode::PRECONDITION_REQUIRED, "expected 428, got {mfa_err}");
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
    assert!(ok["revocation_receipt_id"].as_str().unwrap().starts_with("rev_"));
    assert_eq!(ok["target_subject"], "bob@corp.example");
    assert!(ok["audit_event_id"].as_str().is_some());
    assert!(ok["audit_hash"].as_str().is_some());
    let results = ok["results"].as_array().unwrap();
    assert!(results.iter().any(|r| r["app"] == "ai-guard" && r["status"] == "revoked"));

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
        validate_suite_peer_url("http://169.254.169.254/latest/meta-data", "aifm", "cloud", false, &allowlist),
        Err("ssrf_metadata_or_unroutable_ip")
    );
    assert_eq!(
        validate_suite_peer_url("http://[fd00:ec2::254]/", "aifm", "cloud", false, &allowlist),
        Err("ssrf_metadata_or_unroutable_ip")
    );
    assert_eq!(
        validate_suite_peer_url("file:///etc/passwd", "aifm", "cloud", false, &allowlist),
        Err("forbidden_scheme")
    );
    assert_eq!(
        validate_suite_peer_url("https://user:pass@aifm.cloud.corp.test", "aifm", "cloud", false, &allowlist),
        Err("userinfo_forbidden")
    );
    assert_eq!(
        validate_suite_peer_url("https://ops.demo.ovpt.ai", "ops-console", "cloud", true, &["ops.demo.ovpt.ai".into()]),
        Err("ops_console_forbidden_in_demo")
    );
    assert_eq!(
        validate_suite_peer_url("https://aifm.cloud.corp.test", "aifm", "airgap", false, &allowlist),
        Err("airgap_cross_lane_forbidden")
    );
    assert_eq!(
        validate_suite_peer_url("https://evil.attacker.invalid", "aifm", "cloud", false, &allowlist),
        Err("host_not_in_allowlist")
    );
    assert!(
        validate_suite_peer_url("https://aifm.cloud.corp.test", "aifm", "cloud", false, &allowlist).is_ok()
    );
    assert!(
        validate_suite_peer_url("https://aifm.airgap.corp.test", "aifm", "airgap", false, &allowlist).is_ok()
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

// ============================================================================
// 7. LEV-18: Idempotent Suite Provisioning & IdP Mapping Preview
// ============================================================================

#[tokio::test]
async fn m321_suite_provision_workspace_idempotent_and_idp_mapping_preview() {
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
    assert_eq!(r1["results"].as_array().unwrap().len(), 5);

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
    assert!(csv_exp.as_str().unwrap().starts_with("product,period,workspace,"));
}
