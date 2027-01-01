//! Delegated ApproveEgress and SettleExecution must not inherit tenant-admin
//! enterprise-governance write or tenant-wide emergency containment.
use crate::{
    api::{GatewayState, gateway_router},
    human_authority::native_fixture::{NativeFixture, NativeOpened},
    identity::{HumanCapabilityV1, IdentityChangeV1, MembershipV1, PrincipalRefV1},
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tower::ServiceExt;

fn replace_tenant_capabilities(
    opened: &NativeOpened,
    principal: &PrincipalRefV1,
    capabilities: BTreeSet<HumanCapabilityV1>,
) {
    let mut members = opened.read("A", |store, access| {
        store
            .identity_memberships_scoped(access, principal)
            .unwrap()
    });
    assert_eq!(members.len(), 1);
    let mut member: MembershipV1 = members.remove(0);
    let previous = member.revision;
    member.revision += 1;
    member.capabilities = capabilities;
    opened.mutate_identity(
        "A",
        IdentityChangeV1::Membership {
            expected_revision: previous,
            membership: member,
        },
    );
}

async fn administration_context(state: &GatewayState, token: &str) -> String {
    let request = Request::builder()
        .method("GET")
        .uri("/api/v1/human/identity")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let response = gateway_router(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), 65_536).await.unwrap();
    let identity: Value = serde_json::from_slice(&body).unwrap();
    identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ctx| ctx["tenant_id"] == "A" && ctx["mode"] == "administration")
        .unwrap_or_else(|| panic!("missing administration context in {identity}"))["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn human_call(
    state: &GatewayState,
    method: &str,
    path: &str,
    token: &str,
    context: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("x-aiguard-context", context);
    let request = if let Some(value) = body {
        builder = builder.header("content-type", "application/json");
        builder
            .body(Body::from(serde_json::to_vec(&value).unwrap()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let response = gateway_router(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, parsed)
}

fn provider_write_body() -> Value {
    json!({
        "id": "delegated-provider",
        "display_name": "Delegated Provider",
        "provider_kind": "anthropic",
        "endpoint": "https://api.anthropic.com"
    })
}

fn workspace_policy_body() -> Value {
    json!({
        "instance_lifecycle_mode": "ephemeral",
        "default_storage_mib": 256,
        "default_idle_sleep_secs": 900,
        "allowed_model_ids": ["*"],
        "default_model_id": "astra-6.3",
        "aifm_skills_auto_sync": false
    })
}

fn tenant_contain_body() -> Value {
    json!({
        "target_kind": "tenant",
        "target_id": "A",
        "reason": "Delegated operator tenant contain attempt",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    })
}

async fn assert_delegated_capability_cannot_write_governance(capability: HumanCapabilityV1) {
    let fixture = NativeFixture::new_owned_local();
    {
        let opened = fixture.open();
        replace_tenant_capabilities(&opened, fixture.principal(), BTreeSet::from([capability]));
    }
    let token = NativeFixture::bearer("A");
    let state = GatewayState::for_owned_human_sources(
        fixture.owned_startup(),
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .unwrap();
    let admin_ctx = administration_context(&state, &token).await;

    let (providers_status, providers_body) = human_call(
        &state,
        "POST",
        "/api/v1/human/admin/providers",
        &token,
        &admin_ctx,
        Some(provider_write_body()),
    )
    .await;
    assert_eq!(
        providers_status,
        StatusCode::FORBIDDEN,
        "{capability:?} provider write: {providers_body}"
    );

    let (policy_status, policy_body) = human_call(
        &state,
        "PUT",
        "/api/v1/human/admin/workspace-policy",
        &token,
        &admin_ctx,
        Some(workspace_policy_body()),
    )
    .await;
    assert_eq!(
        policy_status,
        StatusCode::FORBIDDEN,
        "{capability:?} workspace-policy write: {policy_body}"
    );

    let (contain_status, contain_body) = human_call(
        &state,
        "POST",
        "/api/v1/human/emergency/contain",
        &token,
        &admin_ctx,
        Some(tenant_contain_body()),
    )
    .await;
    assert_eq!(
        contain_status,
        StatusCode::FORBIDDEN,
        "{capability:?} tenant contain: {contain_body}"
    );
}

#[tokio::test]
async fn approve_egress_only_administration_cannot_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_write_governance(HumanCapabilityV1::ApproveEgress).await;
}

#[tokio::test]
async fn settle_execution_only_administration_cannot_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_write_governance(HumanCapabilityV1::SettleExecution).await;
}

#[tokio::test]
async fn manage_memberships_administration_keeps_governance_write_and_tenant_contain_gate() {
    let fixture = NativeFixture::new_owned_local();
    {
        let opened = fixture.open();
        replace_tenant_capabilities(
            &opened,
            fixture.principal(),
            BTreeSet::from([HumanCapabilityV1::ManageMemberships]),
        );
    }
    let token = NativeFixture::bearer("A");
    let state = GatewayState::for_owned_human_sources(
        fixture.owned_startup(),
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .unwrap();
    let admin_ctx = administration_context(&state, &token).await;

    let (providers_status, providers_body) = human_call(
        &state,
        "POST",
        "/api/v1/human/admin/providers",
        &token,
        &admin_ctx,
        Some(provider_write_body()),
    )
    .await;
    assert_ne!(
        providers_status,
        StatusCode::FORBIDDEN,
        "ManageMemberships provider write: {providers_body}"
    );

    let (policy_status, policy_body) = human_call(
        &state,
        "PUT",
        "/api/v1/human/admin/workspace-policy",
        &token,
        &admin_ctx,
        Some(workspace_policy_body()),
    )
    .await;
    assert_ne!(
        policy_status,
        StatusCode::FORBIDDEN,
        "ManageMemberships workspace-policy write: {policy_body}"
    );

    let (contain_status, contain_body) = human_call(
        &state,
        "POST",
        "/api/v1/human/emergency/contain",
        &token,
        &admin_ctx,
        Some(tenant_contain_body()),
    )
    .await;
    assert_eq!(
        contain_status,
        StatusCode::PRECONDITION_REQUIRED,
        "ManageMemberships tenant contain still requires MFA: {contain_body}"
    );
}
