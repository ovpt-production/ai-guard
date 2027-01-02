//! Delegated capabilities (`ApproveEgress`, `SettleExecution`, `ApproveLaunch`,
//! `StopSession`) must stay inside their documented ceilings:
//! - Without `ReadConfiguration`, `ReadTenantMetadata`, or governance write,
//!   `GET /admin/{providers,models,workspace-policy}` returns `403`.
//! - With `ReadConfiguration` or `ReadTenantMetadata` (and no governance write),
//!   reads succeed with `can_manage: false`, `can_sync_skills: false`, and no
//!   vault secret metadata, while writes and tenant containment return `403`.
//! - `AdminEmergencyContain` requires `ManageMemberships` or
//!   `StopSession + has_enterprise_governance_write` (never `StopSession` alone).

use crate::{
    api::{GatewayState, gateway_router},
    audit::{AuditCapacityPolicyV1, FreshTenantProfile, WorkloadAuditPolicyV1},
    control::egress_flow::Source16EgressLimitsV1,
    control_fs::Directory,
    human_authority::{
        HumanAuthorityClosureV1, HumanConfigurationFileKindV1, HumanSourcesConfigurationV1,
        startup::{HumanOwnedSourceOptions, HumanOwnedStartupBundle, HumanOwnedStartupRequest},
    },
    identity::{ContextModeV1, HumanCapabilityV1},
    operations::{InitialOwnedOperator, initialize_fresh_owned_sqlite_with_profile},
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::fs::PermissionsExt;
use tower::ServiceExt;

struct Persona {
    _temp: tempfile::TempDir,
    state: GatewayState,
    bearer: String,
    admin_ctx: String,
}

fn open_store16_bundle(
    installation: &crate::operations::FreshOwnedSqliteInstallation,
    limits: Source16EgressLimitsV1,
) -> HumanOwnedStartupBundle {
    let manifest_dir = Directory::open_existing(installation.manifest.parent().unwrap()).unwrap();
    let registry_dir = Directory::open_existing(installation.registry.parent().unwrap()).unwrap();
    let manifest = manifest_dir
        .read_private_file(
            installation.manifest.file_name().unwrap().to_str().unwrap(),
            65_536,
        )
        .unwrap();
    let registry = registry_dir
        .read_private_file(
            installation.registry.file_name().unwrap().to_str().unwrap(),
            65_536,
        )
        .unwrap();
    let closure: HumanAuthorityClosureV1 = serde_json::from_slice(manifest.bytes()).unwrap();
    let source_id = closure.sources[0].source_id;
    let configuration = HumanSourcesConfigurationV1::new(
        closure.sources.clone(),
        closure.configuration.clone(),
        vec![(HumanConfigurationFileKindV1::ControlConfiguration, registry)],
    )
    .unwrap();
    let capacity = AuditCapacityPolicyV1::resolved(10_000);
    HumanOwnedStartupBundle::open_native_sqlite_with_limits(
        HumanOwnedStartupRequest {
            manifest,
            configuration,
            sources: BTreeMap::from([(
                source_id,
                HumanOwnedSourceOptions::TenantStore {
                    redactor: Redactor::new(vec![]),
                    max_events: 10_000,
                    workload: WorkloadAuditPolicyV1::resolved(10_000, &capacity),
                    capacity,
                    retention: Default::default(),
                },
            )]),
        },
        &BTreeMap::from([(source_id, limits)]),
    )
    .unwrap()
}

async fn boot_persona(label: &str, capabilities: BTreeSet<HumanCapabilityV1>) -> Persona {
    let temp = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(std::fs::canonicalize(std::env::temp_dir()).unwrap())
        .unwrap();
    let root = temp.path().join("tenant");
    let limits = Source16EgressLimitsV1 {
        max_open_flows: 4,
        max_retained_flows: 16,
    };
    let installation = initialize_fresh_owned_sqlite_with_profile(
        &root,
        "A",
        10_000,
        FreshTenantProfile::Store16(limits),
        Some(InitialOwnedOperator {
            name: label,
            organization: "delegated-org",
            capabilities,
        }),
        |registry, _rev| Ok(registry.digest().to_owned()),
    )
    .unwrap();
    let bearer = std::fs::read_to_string(
        &installation
            .initial_operator
            .as_ref()
            .unwrap()
            .credential_file,
    )
    .unwrap()
    .trim()
    .to_owned();
    let bundle = open_store16_bundle(&installation, limits);
    let state = GatewayState::for_owned_human_sources(
        bundle,
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .unwrap();

    let (status, identity) =
        call(&state, "GET", "/api/v1/human/identity", &bearer, None, None).await;
    assert_eq!(status, StatusCode::OK, "{identity}");
    let admin_ctx = identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ctx| {
            ctx["mode"] == json!(ContextModeV1::Administration) || ctx["mode"] == "administration"
        })
        .unwrap_or_else(|| panic!("{label} must open an Administration context: {identity}"))["id"]
        .as_str()
        .unwrap()
        .to_owned();

    Persona {
        _temp: temp,
        state,
        bearer,
        admin_ctx,
    }
}

async fn call(
    state: &GatewayState,
    method: &str,
    uri: &str,
    bearer: &str,
    context: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(context) = context {
        request = request.header("x-aiguard-context", context);
    }
    let body = match body {
        Some(value) => {
            request = request.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&value).unwrap())
        }
        None => Body::empty(),
    };
    let response = gateway_router(state.clone())
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 262_144).await.unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

fn provider_body(id: &str) -> Value {
    json!({
        "id": id,
        "display_name": "Delegated Probe",
        "provider_kind": "anthropic",
        "endpoint": "https://api.anthropic.com",
        "placement_class": "cloud_external",
        "enabled": true,
        "source": "openbao"
    })
}

fn policy_body() -> Value {
    json!({
        "instance_lifecycle_mode": "ephemeral",
        "default_storage_mib": 256,
        "default_idle_sleep_secs": 1800,
        "allowed_model_ids": ["astra-6.3"],
        "default_model_id": "astra-6.3",
        "aifm_skills_auto_sync": true
    })
}

fn tenant_contain_body() -> Value {
    json!({
        "target_kind": "tenant",
        "target_id": "A",
        "reason": "delegated capability must not contain the tenant",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    })
}

async fn assert_writes_and_contain_forbidden(persona: &Persona, label: &str) {
    let (status, body) = call(
        &persona.state,
        "POST",
        "/api/v1/human/admin/providers",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(provider_body("delegated-probe")),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{label} provider write must be 403, got {status} {body}"
    );

    let (status, body) = call(
        &persona.state,
        "PUT",
        "/api/v1/human/admin/workspace-policy",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(policy_body()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{label} policy write must be 403, got {status} {body}"
    );

    let (status, body) = call(
        &persona.state,
        "POST",
        "/api/v1/human/emergency/contain",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(tenant_contain_body()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{label} tenant contain must be 403 before MFA, got {status} {body}"
    );
}

async fn assert_delegated_capability_cannot_read_or_govern(
    capabilities: BTreeSet<HumanCapabilityV1>,
    label: &str,
) {
    let persona = boot_persona(label, capabilities).await;
    for path in [
        "/api/v1/human/admin/providers",
        "/api/v1/human/admin/models",
        "/api/v1/human/admin/workspace-policy",
    ] {
        let (status, body) = call(
            &persona.state,
            "GET",
            path,
            &persona.bearer,
            Some(&persona.admin_ctx),
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{label} without inventory read must get 403 on {path}, got {status} {body}"
        );
    }
    assert_writes_and_contain_forbidden(&persona, label).await;
}

async fn assert_delegated_reader_is_read_only(
    capabilities: BTreeSet<HumanCapabilityV1>,
    label: &str,
) {
    let persona = boot_persona(label, capabilities).await;

    let (status, providers) = call(
        &persona.state,
        "GET",
        "/api/v1/human/admin/providers",
        &persona.bearer,
        Some(&persona.admin_ctx),
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{label} providers read: {providers}"
    );
    assert_eq!(providers["can_manage"], false, "{label}: {providers}");
    assert!(
        providers["items"][0].get("secret_ref").is_none()
            && providers["items"][0].get("secret_fingerprint").is_none(),
        "{label} must not see vault secret metadata: {providers}"
    );

    let (status, policy) = call(
        &persona.state,
        "GET",
        "/api/v1/human/admin/workspace-policy",
        &persona.bearer,
        Some(&persona.admin_ctx),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{label} policy read: {policy}");
    assert_eq!(policy["can_manage"], false, "{label}: {policy}");
    assert_eq!(policy["can_sync_skills"], false, "{label}: {policy}");

    assert_writes_and_contain_forbidden(&persona, label).await;
}

#[tokio::test]
async fn approve_egress_only_administration_cannot_read_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_read_or_govern(
        BTreeSet::from([HumanCapabilityV1::ApproveEgress]),
        "ApproveEgress-only",
    )
    .await;
}

#[tokio::test]
async fn settle_execution_only_administration_cannot_read_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_read_or_govern(
        BTreeSet::from([HumanCapabilityV1::SettleExecution]),
        "SettleExecution-only",
    )
    .await;
}

#[tokio::test]
async fn administration_stop_session_without_governance_write_cannot_contain_tenant() {
    assert_delegated_capability_cannot_read_or_govern(
        BTreeSet::from([
            HumanCapabilityV1::ApproveLaunch,
            HumanCapabilityV1::StopSession,
        ]),
        "ApproveLaunch+StopSession",
    )
    .await;
    assert_delegated_capability_cannot_read_or_govern(
        BTreeSet::from([
            HumanCapabilityV1::SettleExecution,
            HumanCapabilityV1::StopSession,
        ]),
        "SettleExecution+StopSession",
    )
    .await;
}

#[tokio::test]
async fn delegated_capabilities_with_inventory_read_stay_read_only_and_cannot_contain() {
    assert_delegated_reader_is_read_only(
        BTreeSet::from([
            HumanCapabilityV1::ApproveEgress,
            HumanCapabilityV1::ReadConfiguration,
        ]),
        "ApproveEgress+ReadConfiguration",
    )
    .await;
    assert_delegated_reader_is_read_only(
        BTreeSet::from([
            HumanCapabilityV1::SettleExecution,
            HumanCapabilityV1::ReadTenantMetadata,
            HumanCapabilityV1::StopSession,
        ]),
        "SettleExecution+ReadTenantMetadata+StopSession",
    )
    .await;
}

#[tokio::test]
async fn manage_memberships_administration_keeps_governance_write_and_tenant_contain_gate() {
    let persona = boot_persona(
        "ManageMemberships",
        BTreeSet::from([HumanCapabilityV1::ManageMemberships]),
    )
    .await;

    let (status, providers) = call(
        &persona.state,
        "GET",
        "/api/v1/human/admin/providers",
        &persona.bearer,
        Some(&persona.admin_ctx),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{providers}");
    assert_eq!(providers["can_manage"], true);

    let (status, policy_before) = call(
        &persona.state,
        "GET",
        "/api/v1/human/admin/workspace-policy",
        &persona.bearer,
        Some(&persona.admin_ctx),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{policy_before}");
    assert_eq!(policy_before["can_manage"], true);
    assert_eq!(policy_before["can_sync_skills"], true);

    let (status, body) = call(
        &persona.state,
        "POST",
        "/api/v1/human/admin/providers",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(provider_body("org-admin-probe")),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    let (status, body) = call(
        &persona.state,
        "PUT",
        "/api/v1/human/admin/workspace-policy",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(policy_body()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = call(
        &persona.state,
        "POST",
        "/api/v1/human/emergency/contain",
        &persona.bearer,
        Some(&persona.admin_ctx),
        Some(tenant_contain_body()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::PRECONDITION_REQUIRED,
        "org-admin tenant contain still requires MFA step-up, got {status} {body}"
    );
    assert_eq!(body["error"], "mfa_step_up_required");
}
