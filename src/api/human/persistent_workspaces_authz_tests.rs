//! Authorization regression tests for Mode 2 persistent workspace routes:
//! - Tenant-wide listing requires `Administration` + (`ReadTenantMetadata` || `ManageMemberships`).
//! - Cross-owner readiness, start, pause, kill, sync-skills, and UI-ticket require
//!   `Administration` + `ManageMemberships` (read-only auditors keep listing, never cross-owner action).
//! - `SettleExecution`, `StopSession`, and `ApproveLaunch` alone remain strictly owner-bound.

use super::m311_personal_workspace_and_bootstrap_tests::{
    build_aifm_service, context_id, owned_startup_with_redactor, send_json,
};
use crate::{
    api::GatewayState,
    human_authority::native_fixture::NativeFixture,
    identity::{
        HumanAccountV1, HumanCapabilityV1, IdentityChangeV1, LocalCredentialV1, MembershipV1,
        PrincipalRefV1,
    },
};
use axum::{Router, http::StatusCode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, sync::Arc};
use uuid::Uuid;

fn provision_local_member(
    fixture: &NativeFixture,
    display_name: &str,
    token_byte: &str,
    capabilities: BTreeSet<HumanCapabilityV1>,
) -> String {
    let installation_id = fixture.source("A").installation_id;
    let principal = PrincipalRefV1::HumanLocal {
        installation_id: installation_id.to_string(),
        account_id: Uuid::new_v4().to_string(),
    };
    let token = format!("aigh1_{}", token_byte.repeat(32));
    let digest = hex::encode(Sha256::digest(token.as_bytes()));
    let opened = fixture.open();
    opened.mutate_identity(
        "A",
        IdentityChangeV1::Account {
            expected_revision: 0,
            account: HumanAccountV1 {
                version: 1,
                principal: principal.clone(),
                display_name: display_name.into(),
                revision: 1,
                active: true,
            },
        },
    );
    opened.mutate_identity(
        "A",
        IdentityChangeV1::Credential {
            expected_revision: 0,
            binding: LocalCredentialV1 {
                version: 1,
                credential_id: Uuid::new_v4().to_string(),
                principal: principal.clone(),
                sha256_digest: digest,
                revision: 1,
                active: true,
                expires_at: None,
            },
        },
    );
    opened.mutate_identity(
        "A",
        IdentityChangeV1::Membership {
            expected_revision: 0,
            membership: MembershipV1 {
                version: 1,
                membership_id: Uuid::new_v4().to_string(),
                principal,
                tenant_id: "A".into(),
                organization_scope: "org-a".into(),
                revision: 1,
                active: true,
                capabilities,
            },
        },
    );
    token
}

async fn administration_context(router: &Router, bearer: &str) -> String {
    let (st, identity) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/identity",
        bearer,
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{identity}");
    context_id(&identity, "administration")
}

fn listed_workspace_ids(list: &Value) -> Vec<String> {
    list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["workspace_id"].as_str().unwrap().to_owned())
        .collect()
}

struct WorkspaceAuthzPersonas {
    settler: String,
    settler_stop: String,
    approver: String,
    auditor: String,
    grants_auditor: String,
    tenant_admin: String,
}

fn provision_personas(fixture: &NativeFixture) -> WorkspaceAuthzPersonas {
    WorkspaceAuthzPersonas {
        settler: provision_local_member(
            fixture,
            "Settle Only",
            "77",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::SettleExecution,
            ]),
        ),
        settler_stop: provision_local_member(
            fixture,
            "Settle Stop",
            "88",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::SettleExecution,
                HumanCapabilityV1::StopSession,
            ]),
        ),
        approver: provision_local_member(
            fixture,
            "Approve Only",
            "99",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ApproveLaunch,
            ]),
        ),
        auditor: provision_local_member(
            fixture,
            "Tenant Auditor",
            "bb",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ReadTenantMetadata,
                HumanCapabilityV1::ReadConfiguration,
            ]),
        ),
        grants_auditor: provision_local_member(
            fixture,
            "Grants Inventory Admin",
            "cc",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ReadTenantMetadata,
                HumanCapabilityV1::ManageGrants,
            ]),
        ),
        tenant_admin: provision_local_member(
            fixture,
            "Tenant Admin",
            "aa",
            BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ManageMemberships,
                HumanCapabilityV1::StopSession,
            ]),
        ),
    }
}

async fn start_alice_workspace(router: &Router) -> (String, String) {
    let bearer_a = NativeFixture::bearer("A");
    let (_, id_a) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/identity",
        &bearer_a,
        None,
        None,
    )
    .await;
    let ctx_a = context_id(&id_a, "personal");
    let (st, alice_ws) = send_json(
        router,
        axum::http::Method::POST,
        "/api/v1/human/persistent-workspaces",
        &bearer_a,
        Some(&ctx_a),
        Some(json!({"label": "Alice atelier"})),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{alice_ws}");
    let alice_ws_id = alice_ws["workspace_id"].as_str().unwrap().to_owned();
    let alice_owner = alice_ws["owner_principal_id"].as_str().unwrap().to_owned();
    let (st, started) = send_json(
        router,
        axum::http::Method::POST,
        &format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/start"),
        &bearer_a,
        Some(&ctx_a),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{started}");
    (alice_ws_id, alice_owner)
}

async fn assert_six_cross_owner_routes_forbidden(
    router: &Router,
    label: &str,
    bearer: &str,
    ctx: &str,
    alice_ws_id: &str,
) {
    for (method, path, body) in [
        (
            axum::http::Method::GET,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/readiness"),
            None,
        ),
        (
            axum::http::Method::POST,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/start"),
            Some(json!({})),
        ),
        (
            axum::http::Method::POST,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/ui-ticket"),
            None,
        ),
        (
            axum::http::Method::POST,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/pause"),
            Some(json!({})),
        ),
        (
            axum::http::Method::POST,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/kill"),
            Some(json!({})),
        ),
        (
            axum::http::Method::POST,
            format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/sync-skills"),
            Some(json!({})),
        ),
    ] {
        let (st, refused) = send_json(router, method, &path, bearer, Some(ctx), body).await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "{label} must not act on another principal's workspace via {path}: {refused}"
        );
    }
}

async fn assert_scoped_opener_cannot_list_or_act_cross_owner(
    router: &Router,
    label: &str,
    bearer: &str,
    alice_ws_id: &str,
    alice_owner: &str,
) {
    let ctx = administration_context(router, bearer).await;
    let (st, list) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/persistent-workspaces",
        bearer,
        Some(&ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{label} list: {list}");
    assert!(
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["workspace_id"] != alice_ws_id
                && item["owner_principal_id"] != alice_owner),
        "{label} must not list another principal's workspace: {list}"
    );
    assert_eq!(
        list["can_sync_skills"], false,
        "{label} list must not advertise skills sync: {list}"
    );
    assert_six_cross_owner_routes_forbidden(router, label, bearer, &ctx, alice_ws_id).await;

    let (st, policy) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/admin/workspace-policy",
        bearer,
        Some(&ctx),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "{label} without tenant inventory read must receive 403 on workspace-policy: {policy}"
    );
}

async fn assert_auditor_can_inventory_but_not_act_cross_owner(
    router: &Router,
    auditor: &str,
    alice_ws_id: &str,
    alice_owner: &str,
) {
    let ctx = administration_context(router, auditor).await;
    let (st, list) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/persistent-workspaces",
        auditor,
        Some(&ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "auditor list: {list}");
    assert!(
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["workspace_id"] == alice_ws_id
                && item["owner_principal_id"] == alice_owner),
        "ReadTenantMetadata auditor must keep tenant workspace inventory: {list}"
    );
    assert_eq!(list["can_sync_skills"], false, "auditor list: {list}");
    assert_six_cross_owner_routes_forbidden(
        router,
        "ReadTenantMetadata",
        auditor,
        &ctx,
        alice_ws_id,
    )
    .await;

    let (st, policy) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/admin/workspace-policy",
        auditor,
        Some(&ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "auditor policy: {policy}");
    assert_eq!(policy["can_manage"], false, "{policy}");
    assert_eq!(policy["can_sync_skills"], false, "{policy}");
}

async fn assert_manage_memberships_admin_can_list_and_ticket(
    router: &Router,
    tenant_admin: &str,
    alice_ws_id: &str,
) {
    let admin_ctx = administration_context(router, tenant_admin).await;
    let (st, admin_list) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/persistent-workspaces",
        tenant_admin,
        Some(&admin_ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{admin_list}");
    assert_eq!(admin_list["can_start"], true, "{admin_list}");
    assert_eq!(admin_list["can_sync_skills"], true, "{admin_list}");
    assert!(
        listed_workspace_ids(&admin_list)
            .iter()
            .any(|id| id == alice_ws_id),
        "ManageMemberships administration must list tenant workspaces: {admin_list}"
    );
    let (st, ticket) = send_json(
        router,
        axum::http::Method::POST,
        &format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/ui-ticket"),
        tenant_admin,
        Some(&admin_ctx),
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "ManageMemberships administration must issue a UI ticket: {ticket}"
    );
    let (st, policy) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/admin/workspace-policy",
        tenant_admin,
        Some(&admin_ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{policy}");
    assert_eq!(policy["can_manage"], true, "{policy}");
    assert_eq!(policy["can_sync_skills"], true, "{policy}");
}

async fn assert_grants_auditor_inventory_flags_match_cross_owner_authz(
    router: &Router,
    grants_auditor: &str,
    alice_ws_id: &str,
) {
    let ctx = administration_context(router, grants_auditor).await;
    let (st, list) = send_json(
        router,
        axum::http::Method::GET,
        "/api/v1/human/persistent-workspaces",
        grants_auditor,
        Some(&ctx),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "grants+inventory list: {list}");
    assert!(
        listed_workspace_ids(&list)
            .iter()
            .any(|id| id == alice_ws_id),
        "ManageGrants+ReadTenantMetadata must keep tenant inventory: {list}"
    );
    assert_eq!(list["can_start"], false, "no cross-owner start: {list}");
    assert_eq!(
        list["can_sync_skills"], false,
        "no cross-owner sync_skills: {list}"
    );
    assert_six_cross_owner_routes_forbidden(
        router,
        "ManageGrants+ReadTenantMetadata",
        grants_auditor,
        &ctx,
        alice_ws_id,
    )
    .await;
}

#[tokio::test]
async fn persistent_workspaces_inventory_vs_cross_owner_split_enforces_least_privilege() {
    let tmp = tempfile::tempdir().unwrap();
    let fixture = NativeFixture::new_owned_local();
    let personas = provision_personas(&fixture);
    let tenant_a = Uuid::new_v4();
    let tenant_b = Uuid::new_v4();
    let (aifm, aifm_redactor) = build_aifm_service(tmp.path(), tenant_a, tenant_b, true);
    let state = GatewayState::for_owned_human_sources(
        owned_startup_with_redactor(&fixture, &aifm_redactor),
        crate::policy::Policy::default(),
        None,
        aifm_redactor.clone(),
    )
    .unwrap()
    .with_aifm(Arc::clone(&aifm), aifm_redactor)
    .unwrap();
    let router = crate::api::gateway_router(state);
    let (alice_ws_id, alice_owner) = start_alice_workspace(&router).await;

    for (label, bearer) in [
        ("SettleExecution-only", personas.settler.as_str()),
        (
            "SettleExecution+StopSession",
            personas.settler_stop.as_str(),
        ),
        ("ApproveLaunch-only", personas.approver.as_str()),
    ] {
        assert_scoped_opener_cannot_list_or_act_cross_owner(
            &router,
            label,
            bearer,
            &alice_ws_id,
            &alice_owner,
        )
        .await;
    }
    assert_auditor_can_inventory_but_not_act_cross_owner(
        &router,
        &personas.auditor,
        &alice_ws_id,
        &alice_owner,
    )
    .await;
    assert_grants_auditor_inventory_flags_match_cross_owner_authz(
        &router,
        &personas.grants_auditor,
        &alice_ws_id,
    )
    .await;
    assert_manage_memberships_admin_can_list_and_ticket(
        &router,
        &personas.tenant_admin,
        &alice_ws_id,
    )
    .await;
}
