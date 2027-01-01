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
use tower::ServiceExt;

fn private_tempdir() -> tempfile::TempDir {
    let base = fs::canonicalize(std::env::temp_dir()).unwrap();
    let dir = tempfile::TempDir::new_in(base).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn open_bundle(manifest: &Path, registry: &Path, redactor: &Redactor) -> HumanOwnedStartupBundle {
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

struct DelegatedFixture {
    _dir: tempfile::TempDir,
    router: axum::Router,
    token: String,
    admin_ctx: String,
}

impl DelegatedFixture {
    async fn boot(tenant_id: &str, capabilities: BTreeSet<HumanCapabilityV1>) -> Self {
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
                name: "Delegated Operator",
                organization: "org-delegated-gov",
                capabilities,
            }),
            |registry, _rev| Ok(registry.digest().to_owned()),
        )
        .unwrap();
        let token = fs::read_to_string(&init.initial_operator.as_ref().unwrap().credential_file)
            .unwrap()
            .trim()
            .to_owned();
        let bundle = open_bundle(&init.manifest, &init.registry, &Redactor::new(vec![]));
        let state = GatewayState::for_owned_human_sources(
            bundle,
            Policy::default(),
            None,
            Redactor::new(vec![]),
        )
        .unwrap();
        let router = gateway_router(state);
        let admin_ctx = administration_context(&router, &token).await;
        Self {
            _dir: dir,
            router,
            token,
            admin_ctx,
        }
    }

    async fn call(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {}", self.token))
            .header("x-aiguard-context", &self.admin_ctx);
        let body = match body {
            Some(value) => {
                req = req.header("content-type", "application/json");
                Body::from(serde_json::to_vec(&value).unwrap())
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
}

async fn administration_context(router: &axum::Router, token: &str) -> String {
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/v1/human/identity")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let resp = router.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = to_bytes(resp.into_body(), 262_144).await.unwrap();
    let identity: Value = serde_json::from_slice(&bytes).unwrap();
    identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ctx| ctx["mode"] == "administration")
        .unwrap_or_else(|| panic!("missing administration context in {identity}"))["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn provider_body() -> Value {
    json!({
        "id": "delegated-provider",
        "display_name": "Delegated Provider",
        "provider_kind": "anthropic",
        "endpoint": "https://api.anthropic.com"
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

fn contain_body(tenant_id: &str) -> Value {
    json!({
        "target_kind": "tenant",
        "target_id": tenant_id,
        "reason": "Delegated capability must not cut the tenant",
        "cut_workspace": true,
        "cut_sessions": true,
        "revoke_egress": true
    })
}

async fn assert_delegated_capability_cannot_govern(capability: HumanCapabilityV1, tenant_id: &str) {
    let fixture = DelegatedFixture::boot(tenant_id, BTreeSet::from([capability])).await;

    let (status, body) = fixture
        .call(
            Method::POST,
            "/api/v1/human/admin/providers",
            Some(provider_body()),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{capability:?} provider write: {body}"
    );

    let (status, body) = fixture
        .call(
            Method::PUT,
            "/api/v1/human/admin/workspace-policy",
            Some(policy_body()),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{capability:?} policy write: {body}"
    );

    let (status, body) = fixture
        .call(
            Method::POST,
            "/api/v1/human/emergency/contain",
            Some(contain_body(tenant_id)),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{capability:?} tenant contain: {body}"
    );
}

#[tokio::test]
async fn approve_egress_only_administration_cannot_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_govern(
        HumanCapabilityV1::ApproveEgress,
        "tenant-delegated-egress",
    )
    .await;
}

#[tokio::test]
async fn settle_execution_only_administration_cannot_write_governance_or_contain_tenant() {
    assert_delegated_capability_cannot_govern(
        HumanCapabilityV1::SettleExecution,
        "tenant-delegated-settle",
    )
    .await;
}
