//! Regression: ApproveLaunch-only Administration contexts must not read the
//! tenant AI-provider inventory or workspace policy (AUD-P5-AIGUARD-014).

#![cfg(unix)]

use agentsandbox::{
    api::{GatewayState, dashboard_router_with_options, gateway_router},
    audit::{AuditCapacityPolicyV1, FreshTenantProfile, WorkloadAuditPolicyV1},
    build_identity::DeploymentMode,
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
use axum::Router;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::Path,
};
use tempfile::TempDir;
use tokio::sync::oneshot;

fn private_tempdir() -> TempDir {
    let base = fs::canonicalize(std::env::temp_dir()).unwrap();
    let dir = TempDir::new_in(base).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

async fn start_server(app: Router) -> (SocketAddr, oneshot::Sender<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });
    (addr, tx)
}

fn context_id_for_mode(identity: &Value, mode: &str) -> String {
    identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["mode"] == mode)
        .unwrap_or_else(|| panic!("missing mode {mode} in {identity}"))["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

struct PersonaStack {
    _dir: TempDir,
    _gw_stop: oneshot::Sender<()>,
    _dash_stop: oneshot::Sender<()>,
    dash_url: String,
    token: String,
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

async fn boot_persona_stack(
    tenant_id: &str,
    name: &str,
    capabilities: BTreeSet<HumanCapabilityV1>,
) -> PersonaStack {
    let dir = private_tempdir();
    let limits: Source16EgressLimitsV1 =
        serde_json::from_value(json!({ "max_open_flows": 8, "max_retained_flows": 32 })).unwrap();
    let init = initialize_fresh_owned_sqlite_with_profile(
        &dir.path().join("installation"),
        tenant_id,
        10_000,
        FreshTenantProfile::Store16(limits),
        Some(InitialOwnedOperator {
            name,
            organization: "org-gov-read",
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
    let (gw_addr, gw_stop) = start_server(gateway_router(state)).await;
    let front_dir = dir.path().join("front");
    fs::create_dir(&front_dir).unwrap();
    fs::write(front_dir.join("index.html"), "<html></html>").unwrap();
    let dash_router = dashboard_router_with_options(
        &format!("http://{gw_addr}"),
        None,
        front_dir,
        None,
        true,
        DeploymentMode::Kubernetes,
        false,
    )
    .unwrap();
    let (dash_addr, dash_stop) = start_server(dash_router).await;
    PersonaStack {
        _dir: dir,
        _gw_stop: gw_stop,
        _dash_stop: dash_stop,
        dash_url: format!("http://{dash_addr}"),
        token,
    }
}

async fn identity(http: &reqwest::Client, stack: &PersonaStack) -> Value {
    http.get(format!("{}/api/v1/human/identity", stack.dash_url))
        .bearer_auth(&stack.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn assert_approver_denied_inventory_reads(http: &reqwest::Client, approver: &PersonaStack) {
    let approver_id = identity(http, approver).await;
    let approver_ctx = context_id_for_mode(&approver_id, "administration");
    for path in [
        "/api/v1/human/admin/providers",
        "/api/v1/human/admin/models",
        "/api/v1/human/admin/workspace-policy",
    ] {
        let resp = http
            .get(format!("{}{path}", approver.dash_url))
            .bearer_auth(&approver.token)
            .header("x-aiguard-context", &approver_ctx)
            .send()
            .await
            .unwrap();
        let status = resp.status();
        let body = resp.text().await.unwrap();
        assert_eq!(
            status,
            reqwest::StatusCode::FORBIDDEN,
            "ApproveLaunch-only Administration GET {path} must 403, got {status}: {body}"
        );
        assert!(
            !body.contains("secret_ref")
                && !body.contains("secret_fingerprint")
                && !body.contains("openbao://"),
            "ApproveLaunch-only Administration GET {path} leaked provider secret metadata: {body}"
        );
    }
}

async fn assert_auditor_reads_inventory_without_secret_metadata(
    http: &reqwest::Client,
    auditor: &PersonaStack,
) {
    let auditor_id = identity(http, auditor).await;
    let auditor_ctx = context_id_for_mode(&auditor_id, "administration");
    let aud_providers = http
        .get(format!("{}/api/v1/human/admin/providers", auditor.dash_url))
        .bearer_auth(&auditor.token)
        .header("x-aiguard-context", &auditor_ctx)
        .send()
        .await
        .unwrap();
    assert_eq!(aud_providers.status(), reqwest::StatusCode::OK);
    let aud_providers_json: Value = aud_providers.json().await.unwrap();
    assert_eq!(aud_providers_json["can_manage"], false);
    assert_eq!(aud_providers_json["items"][0]["id"], "ovpt-c14-relay");
    assert!(
        aud_providers_json["items"][0].get("secret_ref").is_none()
            && aud_providers_json["items"][0]
                .get("secret_fingerprint")
                .is_none(),
        "auditor provider list must omit vault secret_ref and secret_fingerprint: {aud_providers_json}"
    );

    let aud_policy = http
        .get(format!(
            "{}/api/v1/human/admin/workspace-policy",
            auditor.dash_url
        ))
        .bearer_auth(&auditor.token)
        .header("x-aiguard-context", &auditor_ctx)
        .send()
        .await
        .unwrap();
    assert_eq!(aud_policy.status(), reqwest::StatusCode::OK);
    let aud_policy_json: Value = aud_policy.json().await.unwrap();
    assert_eq!(aud_policy_json["can_manage"], false);
    assert_eq!(aud_policy_json["can_sync_skills"], false);
}

async fn assert_admin_creates_and_reads_secret_metadata(
    http: &reqwest::Client,
    admin: &PersonaStack,
) {
    let admin_id = identity(http, admin).await;
    let admin_ctx = context_id_for_mode(&admin_id, "administration");
    let synthetic_write_only_key = [
        "sk", "ant", "api03", "gov", "read", "write", "only", "fixture", "00001",
    ]
    .join("-");
    let created = http
        .post(format!("{}/api/v1/human/admin/providers", admin.dash_url))
        .bearer_auth(&admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .json(&json!({
            "id": "anthropic-prod",
            "display_name": "Anthropic Enterprise",
            "provider_kind": "anthropic",
            "endpoint": "https://api.anthropic.com",
            "placement_class": "cloud_external",
            "enabled": true,
            "source": "openbao",
            "secret_ref": "openbao://secret/ai-guard/anthropic",
            "api_key_write_only": synthetic_write_only_key
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), reqwest::StatusCode::CREATED);
    let created_json: Value = created.json().await.unwrap();
    assert_eq!(
        created_json["provider"]["secret_ref"],
        "openbao://secret/ai-guard/anthropic"
    );

    let admin_list = http
        .get(format!("{}/api/v1/human/admin/providers", admin.dash_url))
        .bearer_auth(&admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(admin_list["can_manage"], true);
    let persisted = admin_list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "anthropic-prod")
        .expect("admin list includes created provider");
    assert_eq!(
        persisted["secret_ref"],
        "openbao://secret/ai-guard/anthropic"
    );
    assert!(
        persisted["secret_fingerprint"]
            .as_str()
            .unwrap()
            .starts_with("sha256:")
    );
}

#[tokio::test]
async fn approver_only_administration_cannot_list_providers_or_workspace_policy() {
    agentsandbox::tls::ensure_crypto_provider();
    let approver = boot_persona_stack(
        "tenant-gov-approver",
        "Approver Only",
        BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::ApproveLaunch,
        ]),
    )
    .await;
    let auditor = boot_persona_stack(
        "tenant-gov-auditor",
        "Auditor Reader",
        BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::ReadTenantMetadata,
            HumanCapabilityV1::ReadWorkerRegistry,
            HumanCapabilityV1::ReadBrokerRegistry,
            HumanCapabilityV1::ReadConfiguration,
            HumanCapabilityV1::ReadMemberships,
        ]),
    )
    .await;
    let admin = boot_persona_stack(
        "tenant-gov-admin",
        "Org Admin",
        HumanCapabilityV1::ALL.into_iter().collect(),
    )
    .await;

    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_approver_denied_inventory_reads(&http, &approver).await;
    assert_auditor_reads_inventory_without_secret_metadata(&http, &auditor).await;
    assert_admin_creates_and_reads_secret_metadata(&http, &admin).await;
}
