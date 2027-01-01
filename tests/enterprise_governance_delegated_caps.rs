//! Delegated ApproveEgress and SettleExecution must not confer enterprise
//! governance write or tenant-wide emergency containment.

#![cfg(unix)]

use agentsandbox::{
    api::{GatewayState, gateway_router},
    audit::{AuditCapacityPolicyV1, FreshTenantProfile, WorkloadAuditPolicyV1},
    control::Source16EgressLimitsV1,
    control_fs::Directory,
    human_authority::{
        HumanAuthorityClosureV1, HumanConfigurationFileKindV1, HumanSourcesConfigurationV1,
        startup::{HumanOwnedSourceOptions, HumanOwnedStartupBundle, HumanOwnedStartupRequest},
    },
    identity::HumanCapabilityV1,
    operations::{InitialOwnedOperator, initialize_fresh_owned_sqlite_with_profile},
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    os::unix::fs::PermissionsExt,
    path::Path,
};
use tempfile::TempDir;
use tower::ServiceExt;

fn private_tempdir() -> TempDir {
    let base = fs::canonicalize(std::env::temp_dir()).unwrap();
    let dir = TempDir::new_in(base).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn open_bundle(manifest: &Path, registry: &Path) -> HumanOwnedStartupBundle {
    let redactor = Redactor::new(vec![]);
    let manifest_dir = Directory::open_existing(manifest.parent().unwrap()).unwrap();
    let registry_dir = Directory::open_existing(registry.parent().unwrap()).unwrap();
    let manifest_file = manifest_dir
        .read_private_file(manifest.file_name().unwrap().to_str().unwrap(), 262_144)
        .unwrap();
    let closure: HumanAuthorityClosureV1 = serde_json::from_slice(manifest_file.bytes()).unwrap();
    let registry_file = registry_dir
        .read_private_file(registry.file_name().unwrap().to_str().unwrap(), 262_144)
        .unwrap();
    let capacity = AuditCapacityPolicyV1::resolved(10_000);
    let limits: Source16EgressLimitsV1 =
        serde_json::from_value(json!({ "max_open_flows": 8, "max_retained_flows": 32 })).unwrap();
    let mut source_opts = BTreeMap::new();
    let mut egress_limits = BTreeMap::new();
    for desc in &closure.sources {
        source_opts.insert(
            desc.source_id,
            HumanOwnedSourceOptions::TenantStore {
                redactor: redactor.clone(),
                max_events: 10_000,
                capacity: capacity.clone(),
                workload: WorkloadAuditPolicyV1::resolved(10_000, &capacity),
                retention: Default::default(),
            },
        );
        egress_limits.insert(desc.source_id, limits);
    }
    HumanOwnedStartupBundle::open_native_sqlite_with_limits(
        HumanOwnedStartupRequest {
            manifest: manifest_file,
            configuration: HumanSourcesConfigurationV1::new(
                closure.sources.clone(),
                closure.configuration.clone(),
                vec![(
                    HumanConfigurationFileKindV1::ControlConfiguration,
                    registry_file,
                )],
            )
            .unwrap(),
            sources: source_opts,
        },
        &egress_limits,
    )
    .unwrap()
}

struct DelegatedPersona {
    _dir: TempDir,
    router: Router,
    token: String,
}

impl DelegatedPersona {
    fn boot(tenant_id: &str, name: &str, capabilities: BTreeSet<HumanCapabilityV1>) -> Self {
        let dir = private_tempdir();
        let limits: Source16EgressLimitsV1 =
            serde_json::from_value(json!({ "max_open_flows": 8, "max_retained_flows": 32 }))
                .unwrap();
        let init = initialize_fresh_owned_sqlite_with_profile(
            &dir.path().join("installation"),
            tenant_id,
            10_000,
            FreshTenantProfile::Store16(limits),
            Some(InitialOwnedOperator {
                name,
                organization: "org-delegated-caps",
                capabilities,
            }),
            |registry, _rev| Ok(registry.digest().to_owned()),
        )
        .unwrap();
        let token = fs::read_to_string(&init.initial_operator.as_ref().unwrap().credential_file)
            .unwrap()
            .trim()
            .to_owned();
        let bundle = open_bundle(&init.manifest, &init.registry);
        let state = GatewayState::for_owned_human_sources(
            bundle,
            Policy::default(),
            None,
            Redactor::new(vec![]),
        )
        .unwrap();
        Self {
            _dir: dir,
            router: gateway_router(state),
            token,
        }
    }

    async fn call(
        &self,
        method: Method,
        uri: &str,
        ctx: Option<&str>,
        step_up: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {}", self.token));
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

    async fn administration_context(&self) -> String {
        let (status, identity) = self
            .call(Method::GET, "/api/v1/human/identity", None, None, None)
            .await;
        assert_eq!(status, StatusCode::OK, "identity failed: {identity}");
        identity["contexts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["mode"] == "administration")
            .unwrap_or_else(|| panic!("missing administration context in {identity}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn step_up(&self, ctx: &str) -> String {
        let (status, body) = self
            .call(
                Method::POST,
                "/api/v1/human/auth/step-up",
                Some(ctx),
                None,
                Some(json!({
                    "method": "reauth_credential",
                    "confirm_credential": self.token
                })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "MFA step-up failed: {body}");
        body["step_up_token"].as_str().unwrap().to_owned()
    }
}

fn provider_write_body(id: &str) -> Value {
    json!({
        "id": id,
        "display_name": "Delegated Write Probe",
        "provider_kind": "anthropic",
        "endpoint": "https://api.anthropic.com"
    })
}

fn workspace_policy_body() -> Value {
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
        "target_id": "tenant-delegated",
        "reason": "Delegated capability must not tenant-contain",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    })
}

async fn assert_delegated_capability_cannot_govern(persona: &DelegatedPersona, label: &str) {
    let ctx = persona.administration_context().await;

    let (providers_status, providers) = persona
        .call(
            Method::GET,
            "/api/v1/human/admin/providers",
            Some(&ctx),
            None,
            None,
        )
        .await;
    assert_eq!(
        providers_status,
        StatusCode::OK,
        "{label} should still read providers in Administration: {providers}"
    );
    assert_eq!(
        providers["can_manage"], false,
        "{label} must not be advertised as a governance writer: {providers}"
    );

    let (create_status, create_body) = persona
        .call(
            Method::POST,
            "/api/v1/human/admin/providers",
            Some(&ctx),
            None,
            Some(provider_write_body(&format!("probe-{label}"))),
        )
        .await;
    assert_eq!(
        create_status,
        StatusCode::FORBIDDEN,
        "{label} provider write must be 403, got {create_status}: {create_body}"
    );

    let (policy_status, policy_body) = persona
        .call(
            Method::PUT,
            "/api/v1/human/admin/workspace-policy",
            Some(&ctx),
            None,
            Some(workspace_policy_body()),
        )
        .await;
    assert_eq!(
        policy_status,
        StatusCode::FORBIDDEN,
        "{label} workspace-policy write must be 403, got {policy_status}: {policy_body}"
    );

    let step_up = persona.step_up(&ctx).await;
    let (contain_status, contain_body) = persona
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            Some(&ctx),
            Some(&step_up),
            Some(tenant_contain_body()),
        )
        .await;
    assert_eq!(
        contain_status,
        StatusCode::FORBIDDEN,
        "{label} tenant contain must be 403, got {contain_status}: {contain_body}"
    );
}

#[tokio::test]
async fn approve_egress_only_administration_cannot_write_governance_or_tenant_contain() {
    let persona = DelegatedPersona::boot(
        "tenant-approve-egress",
        "Egress Approver",
        BTreeSet::from([HumanCapabilityV1::ApproveEgress]),
    );
    assert_delegated_capability_cannot_govern(&persona, "approve-egress").await;
}

#[tokio::test]
async fn settle_execution_only_administration_cannot_write_governance_or_tenant_contain() {
    let persona = DelegatedPersona::boot(
        "tenant-settle-execution",
        "Execution Settler",
        BTreeSet::from([HumanCapabilityV1::SettleExecution]),
    );
    assert_delegated_capability_cannot_govern(&persona, "settle-execution").await;
}

#[tokio::test]
async fn manage_memberships_administration_keeps_governance_write() {
    let persona = DelegatedPersona::boot(
        "tenant-manage-memberships",
        "Org Admin",
        BTreeSet::from([HumanCapabilityV1::ManageMemberships]),
    );
    let ctx = persona.administration_context().await;
    let (create_status, create_body) = persona
        .call(
            Method::POST,
            "/api/v1/human/admin/providers",
            Some(&ctx),
            None,
            Some(provider_write_body("org-admin-provider")),
        )
        .await;
    assert_eq!(
        create_status,
        StatusCode::CREATED,
        "ManageMemberships must keep provider write: {create_body}"
    );
}
