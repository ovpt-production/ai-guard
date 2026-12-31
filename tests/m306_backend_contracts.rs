//! Mandat 306 Phase 1A — Backend Contract & Security Qualification Suite:
//! - UX-23: Same-origin interstitial launch handoff (`/_auth/launch`, `launch.js`, `launch.css`,
//!   `/_auth/readiness`), strict `PISTE-GUARD-04` (`GET /_auth/exchange -> 405`, foreign
//!   `Origin -> 403`), human `readiness`, `start` (1-click wake), `sync-skills`, `launch_path`.
//! - UX-30: Dashboard SPA History-API fallback (`200 OK` + `Cache-Control: no-cache`, traversal
//!   blocked, reserved prefixes stay `404`, CSP `form-action 'self'` & `font-src 'self'`).
//! - UX-25: Strict RBAC (`user`/Personal vs `auditor` read-only Admin vs `org-admin` write Admin)
//!   on telemetry, approvals, summary, egress, policy simulate/explain, enterprise admin.
//! - UX-26 & UX-27: Persistent PVC `256–512 Mi`, configurable `accessModes`, Zero-Secret worker
//!   env (`WORKSPACE_DIR`, `UNLEASH_SKILLS_DIR`, `UNLEASH_AIFM_SKILLS_URL`,
//!   `UNLEASH_MODELS_CATALOG_URL`), distroless `init-workspace-dirs` initContainer,
//!   Enterprise Admin `/admin/providers` (write-only vault, zero leak), `/admin/models`
//!   (dynamic + `astra-6.3`), `/admin/workspace-policy`.
//! - UX-19: Hardened `deploy/kubernetes/homelab/base/gateway.yaml` probes, preStop & HA annotations.

#![cfg(unix)]

use agentsandbox::{
    aifm::{
        AifmAllowedImageV1, AifmClock, AifmMachineCredentialConfig, AifmMachineRole, AifmService,
        AifmServiceRuntimeOptions, DEFAULT_SKILLS_DIR, DEFAULT_WORKSPACE_DIR, PVC_ACCESS_MODE_RWO,
        PVC_ACCESS_MODE_RWOP, PersistentWorkspaceBackend, PersistentWorkspaceBackendError,
        PersistentWorkspaceC14RelayConfigV1, PersistentWorkspaceRecordV1,
        PersistentWorkspaceResourcesV1, PersistentWorkspaceRuntimeKindV1,
        PersistentWorkspaceStateV1, UI_PROXY_COOKIE_NAME, build_kubernetes_workspace_pod,
        build_kubernetes_workspace_pvc_with_access_mode, build_zero_secret_worker_env,
    },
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
    runtime::kubernetes::{
        BackendFuture, DeleteJobOutcome, JobLaunchSpec, KubernetesJobError,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation,
    },
};
use axum::{Router, http::StatusCode};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
};
use tempfile::TempDir;
use tokio::sync::oneshot;
use uuid::Uuid;

const AIFM_OP_TOKEN: &str = "m306-aifm-operator-token-000000000000001";
const IMAGE_DIGEST: &str =
    "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const IMAGE_REF: &str = "docker.io/dolicorp/unleash-worker@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const READINESS_POLICY_JSON: &str = r#"{
  "allowed_argv": [["/usr/local/bin/unleash-worker"]],
  "denied_executables": [
    "sh","bash","curl","wget","rm","dd","mkfs","mount","umount",
    "sudo","su","docker","podman","nsenter","unshare","reboot","shutdown"
  ]
}"#;
const BASE_NOW: i64 = 1_893_600_000;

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

struct ManualClock(AtomicI64);
impl ManualClock {
    fn new(now: i64) -> Arc<Self> {
        Arc::new(Self(AtomicI64::new(now)))
    }
}
impl AifmClock for ManualClock {
    fn now_unix(&self) -> i64 {
        self.0.load(Ordering::Acquire)
    }
}

struct NoopMissionBackend;
impl MissionRuntimeBackend for NoopMissionBackend {
    fn cluster_id(&self) -> &str {
        "m306-cluster"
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
    fn delete_job_with_uid<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BackendFuture<'a, DeleteJobOutcome> {
        Box::pin(async { Ok(DeleteJobOutcome::AlreadyAbsent) })
    }
}

#[derive(Default)]
struct InMemoryWorkspaceBackend {
    running: Mutex<HashMap<Uuid, String>>,
}
impl PersistentWorkspaceBackend for InMemoryWorkspaceBackend {
    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        _proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        let ep = "http://127.0.0.1:1".to_owned();
        self.running
            .lock()
            .unwrap()
            .insert(record.workspace_id, ep.clone());
        Ok(ep)
    }

    fn pause_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        self.running.lock().unwrap().remove(&record.workspace_id);
        Ok(())
    }

    fn checkpoint_workspace(
        &self,
        _record: &PersistentWorkspaceRecordV1,
        output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
        fs::write(output_path, b"m306-checkpoint").map_err(|e| {
            PersistentWorkspaceBackendError::new(format!("write checkpoint: {e}"), true)
        })?;
        Ok(("0".repeat(64), 15))
    }

    fn kill_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        _remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        self.running.lock().unwrap().remove(&record.workspace_id);
        Ok(true)
    }
}

fn open_bundle(
    manifest: &Path,
    registry: &Path,
    redactor: &Redactor,
) -> (HumanOwnedStartupBundle, Uuid, PathBuf) {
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
    let mut store_path = PathBuf::new();
    for desc in &closure.sources {
        if desc.tenant_id.is_some() {
            store_path = desc.storage_binding.path().to_path_buf();
        }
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
    let installation_id = closure.installation_id;
    let bundle = HumanOwnedStartupBundle::open_native_sqlite_with_limits(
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
    .unwrap();
    (bundle, installation_id, store_path)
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
    store_path: PathBuf,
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
            organization: "org-m306",
            capabilities,
        }),
        |registry, _rev| Ok(registry.digest().to_owned()),
    )
    .unwrap();
    let token = fs::read_to_string(&init.initial_operator.as_ref().unwrap().credential_file)
        .unwrap()
        .trim()
        .to_owned();
    let (bundle, _, store_path) =
        open_bundle(&init.manifest, &init.registry, &Redactor::new(vec![]));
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
        store_path,
    }
}

// ============================================================================
// Test 1: UX-23 Interstitial Same-Origin Launch + PISTE-GUARD-04 + Human Routes
// ============================================================================

#[tokio::test]
async fn ux23_interstitial_launch_handoff_preserves_piste_guard_04_and_human_routes() {
    let dir = private_tempdir();
    let tenant_uuid = Uuid::new_v4();
    let tenant_slug = tenant_uuid.to_string();
    let limits: Source16EgressLimitsV1 =
        serde_json::from_value(json!({ "max_open_flows": 8, "max_retained_flows": 32 })).unwrap();
    let init = initialize_fresh_owned_sqlite_with_profile(
        &dir.path().join("installation"),
        &tenant_slug,
        10_000,
        FreshTenantProfile::Store16(limits),
        Some(InitialOwnedOperator {
            name: "Michel Comptable",
            organization: "org-m306",
            capabilities: BTreeSet::from([
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::SendSessionMessage,
                HumanCapabilityV1::StopSession,
            ]),
        }),
        |registry, _rev| Ok(registry.digest().to_owned()),
    )
    .unwrap();
    let michel_token = fs::read_to_string(&init.initial_operator.as_ref().unwrap().credential_file)
        .unwrap()
        .trim()
        .to_owned();

    // Boot Mode 2 AIFM service with dedicated ws_origin and InMemoryWorkspaceBackend.
    let aifm_dir = dir.path().join("aifm");
    fs::create_dir_all(&aifm_dir).unwrap();
    fs::set_permissions(&aifm_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let op_tok_path = dir.path().join("op.token");
    fs::write(&op_tok_path, AIFM_OP_TOKEN).unwrap();
    fs::set_permissions(&op_tok_path, fs::Permissions::from_mode(0o600)).unwrap();

    let redactor = Redactor::new(vec![AIFM_OP_TOKEN.to_owned()]);
    let (bundle, installation_id, _) = open_bundle(&init.manifest, &init.registry, &redactor);
    let initial_policy: Policy = serde_json::from_str(READINESS_POLICY_JSON).unwrap();
    let (aifm_svc, _, aifm_redactor) = AifmService::new(
        &aifm_dir,
        AifmServiceRuntimeOptions {
            tenant_id: tenant_uuid,
            installation_id,
            max_active_missions: 8,
            policy_freshness_window_seconds: 30,
            watched_policy_file: None,
            worker_service_account: "unleash-worker".into(),
            workload_issuer: "https://kubernetes.default.svc".into(),
            projected_token_audience: "ai-guard".into(),
            projected_token_expiration_seconds: 600,
            gvisor_runtime_class_name: Some("gvisor".into()),
            gvisor_runtime_class_handler: Some("runsc".into()),
            worker_mtls_secret_name: Some("worker-mtls".into()),
            allowed_images: vec![AifmAllowedImageV1 {
                image_ref: IMAGE_REF.into(),
                image_digest: IMAGE_DIGEST.into(),
            }],
        },
        &[AifmMachineCredentialConfig {
            credential_id: "m306-op".into(),
            principal_id: Uuid::new_v4(),
            tenant_id: tenant_uuid,
            installation_id,
            role: AifmMachineRole::MissionOperator,
            token_file: op_tok_path,
            mtls_allowed_identities: Vec::new(),
        }],
        initial_policy,
        READINESS_POLICY_JSON.as_bytes(),
        Arc::new(NoopMissionBackend),
        ManualClock::new(BASE_NOW),
        &redactor,
    )
    .unwrap();
    aifm_svc
        .attach_persistent_workspace_backend(Arc::new(InMemoryWorkspaceBackend::default()))
        .unwrap();
    aifm_svc
        .attach_ui_proxy_origin("https://{workspace}.ws.ai-guard.qa.k8s.home.arpa")
        .unwrap();

    let state =
        GatewayState::for_owned_human_sources(bundle, Policy::default(), None, redactor.clone())
            .unwrap()
            .with_aifm(Arc::clone(&aifm_svc), aifm_redactor)
            .unwrap();
    let (gw_addr, _gw_stop) = start_server(gateway_router(state)).await;
    let front_dir = dir.path().join("front");
    fs::create_dir(&front_dir).unwrap();
    fs::write(
        front_dir.join("index.html"),
        "<!doctype html><html><body>SPA</body></html>",
    )
    .unwrap();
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
    let (dash_addr, _dash_stop) = start_server(dash_router).await;
    let gw_url = format!("http://{gw_addr}");
    let dash_url = format!("http://{dash_addr}");
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // Resolve Michel's personal context & canonical owner_principal_id via dashboard proxy.
    let michel_id: Value = http
        .get(format!("{dash_url}/api/v1/human/identity"))
        .bearer_auth(&michel_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let michel_ctx = context_id_for_mode(&michel_id, "personal");
    let michel_owner_id = format!(
        "local:{}:{}",
        michel_id["principal"]["installation_id"].as_str().unwrap(),
        michel_id["principal"]["account_id"].as_str().unwrap()
    );

    // Provision a persistent workspace for Michel with 512 MiB storage_mib!
    let ws_create: Value = http
        .post(format!(
            "{gw_url}/api/v1/installations/{installation_id}/persistent-workspaces"
        ))
        .bearer_auth(AIFM_OP_TOKEN)
        .json(&json!({
            "schema_version": "aifm.persistent-workspace.v1",
            "owner_principal_id": michel_owner_id,
            "owner_display_name": "Michel Comptable",
            "label": "Espace Michel",
            "image_digest": IMAGE_DIGEST,
            "runtime_kind": "kubernetes",
            "resources": {
                "cpu_millicores": 1000,
                "memory_mib": 1024,
                "storage_gib": 1,
                "storage_mib": 512
            },
            "idle_sleep_secs": 3600,
            "c14_relay_config": {
                "relay_url": "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/worker-missions/relay",
                "model_profile_id": "sovereign-c14-default",
                "guardport_url": "https://gateway.ai-guard.svc.cluster.local:8443"
            }
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ws_id = Uuid::parse_str(ws_create["workspace_id"].as_str().unwrap()).unwrap();
    assert_eq!(ws_create["state"], "PROVISIONING");
    assert_eq!(ws_create["resources"]["storage_mib"], 512);

    let ws_host = format!("w-{}.ws.ai-guard.qa.k8s.home.arpa", ws_id.simple());
    let ws_origin = format!("https://{ws_host}");

    // 0. While PROVISIONING, public /_auth/readiness reports ready=false, stage="pod_starting"
    //    and 1-click human POST .../start transitions it to RUNNING!
    let prov_ready: Value = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/readiness"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prov_ready["state"], "PROVISIONING");
    assert_eq!(prov_ready["ready"], false);
    assert_eq!(prov_ready["stage"], "workspace_mounting");
    assert_eq!(prov_ready["expired"], false);
    assert_eq!(prov_ready["transition_active"], false);

    let started: Value = http
        .post(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/start"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(started["state"], "RUNNING");

    // 1. Human ui-ticket returns BOTH launch_path and exchange_path.
    let ticket_resp: Value = http
        .post(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/ui-ticket"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ticket = ticket_resp["ticket"].as_str().unwrap().to_owned();
    assert_eq!(
        ticket_resp["launch_path"],
        format!("/ui-proxy/workspaces/{ws_id}/_auth/launch")
    );
    assert_eq!(
        ticket_resp["exchange_path"],
        format!("/ui-proxy/workspaces/{ws_id}/_auth/exchange")
    );

    // 2. PISTE-GUARD-04 invariant: GET /_auth/exchange MUST STILL return 405 Method Not Allowed!
    let get_exchange = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/exchange?ticket={ticket}"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap();
    assert_eq!(get_exchange.status(), StatusCode::METHOD_NOT_ALLOWED);

    // 3. OPUS-033 invariant: POST /_auth/exchange with foreign Origin MUST return 403 Forbidden!
    let foreign_exchange = http
        .post(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/exchange"
        ))
        .header("host", &ws_host)
        .header("origin", "https://ai-guard.qa.k8s.home.arpa")
        .json(&json!({ "ticket": ticket }))
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_exchange.status(), StatusCode::FORBIDDEN);

    // 4. UX-23: GET /_auth/launch with cross-site top-level navigation & ovpt_theme=dark cookie!
    let launch_resp = http
        .get(format!("{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/launch"))
        .header("host", &ws_host)
        .header("cookie", "ovpt_theme=dark")
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-mode", "navigate")
        .header("sec-fetch-dest", "document")
        .send()
        .await
        .unwrap();
    assert_eq!(launch_resp.status(), StatusCode::OK);
    let launch_csp = launch_resp
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        launch_csp,
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    assert_eq!(
        launch_resp.headers().get("referrer-policy").unwrap(),
        "no-referrer"
    );
    assert_eq!(
        launch_resp.headers().get("cache-control").unwrap(),
        "no-store"
    );
    assert_eq!(
        launch_resp
            .headers()
            .get("strict-transport-security")
            .unwrap(),
        "max-age=31536000; includeSubDomains"
    );
    let launch_html = launch_resp.text().await.unwrap();
    assert!(launch_html.contains("data-theme=\"dark\""));
    assert!(launch_html.contains(&format!("/ui-proxy/workspaces/{ws_id}/_auth/launch.css")));
    assert!(launch_html.contains(&format!("/ui-proxy/workspaces/{ws_id}/_auth/launch.js")));
    assert!(launch_html.contains(&format!(
        "/ui-proxy/workspaces/{ws_id}/_auth/assets/ai-guard-light.webp"
    )));
    assert!(launch_html.contains(&format!(
        "/ui-proxy/workspaces/{ws_id}/_auth/assets/favicon.svg"
    )));
    assert!(launch_html.contains("<title>OVPT · AI-Guard —"));
    assert!(!launch_html.contains("launch-badge-dot"));
    assert!(!launch_html.contains("Handoff same-origin"));
    assert!(launch_html.contains("data-stage=\"checking\""));
    assert!(launch_html.contains("<noscript>"));
    assert!(!launch_html.contains("<style"));
    assert!(!launch_html.contains("style=\""));
    assert!(!launch_html.contains("onclick="));

    // AUI-3553 + AUI-3559: English lang (?lang=en) and system theme preference on /_auth/launch.
    let launch_en_sys = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/launch?lang=en"
        ))
        .header("host", &ws_host)
        .header("cookie", "ovpt_theme=system")
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-mode", "navigate")
        .header("sec-fetch-dest", "document")
        .send()
        .await
        .unwrap();
    assert_eq!(launch_en_sys.status(), StatusCode::OK);
    let launch_en_html = launch_en_sys.text().await.unwrap();
    assert!(launch_en_html.contains("lang=\"en\""));
    assert!(launch_en_html.contains("data-theme-preference=\"system\""));
    assert!(!launch_en_html.contains("data-theme=\"light\""));
    assert!(launch_en_html.contains("Opening your Unleash workspace"));

    // Reject query string with ticket or unknown params on /_auth/launch (never allow ?ticket=... in URL/logs).
    for bad_q in ["?ticket=leak", "?lang=en&ticket=leak", "?foo=bar"] {
        let launch_with_query = http
            .get(format!(
                "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/launch{bad_q}"
            ))
            .header("host", &ws_host)
            .send()
            .await
            .unwrap();
        assert_eq!(
            launch_with_query.status(),
            StatusCode::BAD_REQUEST,
            "{bad_q}"
        );
    }

    // 4b. AUI-3551/3552: Official v3 assets served same-origin with HSTS & strict CSP; unknown -> 404.
    for (asset, expected_ct) in [
        ("ai-guard-light.webp", "image/webp"),
        ("ai-guard-dark.webp", "image/webp"),
        ("favicon.svg", "image/svg+xml"),
        ("favicon-32x32.png", "image/png"),
    ] {
        let asset_resp = http
            .get(format!(
                "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/assets/{asset}"
            ))
            .header("host", &ws_host)
            .send()
            .await
            .unwrap();
        assert_eq!(asset_resp.status(), StatusCode::OK, "asset {asset}");
        assert_eq!(
            asset_resp.headers().get("content-type").unwrap(),
            expected_ct
        );
        assert_eq!(
            asset_resp
                .headers()
                .get("strict-transport-security")
                .unwrap(),
            "max-age=31536000; includeSubDomains"
        );
        assert!(!asset_resp.bytes().await.unwrap().is_empty());
    }
    let bad_asset = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/assets/does-not-exist.png"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_asset.status(), StatusCode::NOT_FOUND);

    // 5. GET /_auth/launch.js & launch.css
    let js_resp = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/launch.js"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap();
    assert_eq!(js_resp.status(), StatusCode::OK);
    let js_body = js_resp.text().await.unwrap();
    assert!(js_body.contains("history.replaceState"));
    assert!(js_body.contains("/_auth/readiness"));
    assert!(js_body.contains("/_auth/exchange"));
    assert!(js_body.contains("same-origin"));

    let css_resp = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/launch.css"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap();
    assert_eq!(css_resp.status(), StatusCode::OK);
    let css_body = css_resp.text().await.unwrap();
    assert!(
        css_body.contains("#F8FAFC")
            && css_body.contains("#0F172A")
            && css_body.contains("#E2FA66")
    );
    assert!(css_body.contains("#0B0F14") && css_body.contains("#131A24"));
    let css_lower = css_body.to_ascii_lowercase();
    for forbidden in [
        "#2563eb", "#3b82f6", "#1d4ed8", "#60a5fa", "#151713", "#161714", "#1c1f19", "#272b23",
        "#e2f471", "#d6ea56", "#c8de44", "#efffa1", "#171b07",
    ] {
        assert!(
            !css_lower.contains(forbidden),
            "launch.css must not contain forbidden color {forbidden}"
        );
    }

    // 6. GET /_auth/readiness returns safe minimal JSON without secrets/IPs/identities.
    let readiness_resp = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/readiness"
        ))
        .header("host", &ws_host)
        .send()
        .await
        .unwrap();
    assert_eq!(readiness_resp.status(), StatusCode::OK);
    assert_eq!(
        readiness_resp
            .headers()
            .get("strict-transport-security")
            .unwrap(),
        "max-age=31536000; includeSubDomains"
    );
    let readiness_json: Value = readiness_resp.json().await.unwrap();
    assert_eq!(readiness_json["state"], "RUNNING");
    assert_eq!(readiness_json["ready"], true);
    assert_eq!(readiness_json["stage"], "ready");
    assert_eq!(readiness_json["expired"], false);
    assert_eq!(readiness_json["transition_active"], false);
    let raw_readiness = readiness_json.to_string();
    assert!(!raw_readiness.contains("127.0.0.1"));
    assert!(!raw_readiness.contains(&michel_owner_id));
    assert!(!raw_readiness.contains(&tenant_slug));

    // Wrong host on /_auth/readiness -> 403 Forbidden.
    let bad_host = http
        .get(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/readiness"
        ))
        .header("host", "ai-guard.qa.k8s.home.arpa")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status(), StatusCode::FORBIDDEN);

    // 7. Same-origin POST /_auth/exchange succeeds, sets __Secure-aiguard_ws_ui cookie, and replay fails 401.
    let ok_exchange = http
        .post(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/exchange"
        ))
        .header("host", &ws_host)
        .header("origin", &ws_origin)
        .header("sec-fetch-site", "same-origin")
        .json(&json!({ "ticket": ticket }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_exchange.status(), StatusCode::OK);
    assert_eq!(
        ok_exchange
            .headers()
            .get("strict-transport-security")
            .unwrap(),
        "max-age=31536000; includeSubDomains"
    );
    let set_cookie = ok_exchange
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(set_cookie.starts_with(&format!("{UI_PROXY_COOKIE_NAME}=")));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("Secure"));
    assert!(set_cookie.contains("SameSite=Strict"));

    let replay_exchange = http
        .post(format!(
            "{gw_url}/ui-proxy/workspaces/{ws_id}/_auth/exchange"
        ))
        .header("host", &ws_host)
        .header("origin", &ws_origin)
        .header("sec-fetch-site", "same-origin")
        .json(&json!({ "ticket": ticket }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_exchange.status(), StatusCode::UNAUTHORIZED);

    // 8. Human authenticated readiness, pause -> 1-click start -> sync-skills (via dashboard proxy)!
    let human_ready: Value = http
        .get(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/readiness"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(human_ready["ready"], true);
    assert_eq!(human_ready["expired"], false);
    assert_eq!(human_ready["transition_active"], false);

    let paused: Value = http
        .post(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/pause"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .json(&json!({ "reason": "idle_test" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(paused["state"], "PAUSED");

    let woke: Value = http
        .post(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/start"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(woke["state"], "RUNNING");

    let synced: Value = http
        .post(format!(
            "{dash_url}/api/v1/human/persistent-workspaces/{ws_id}/sync-skills"
        ))
        .bearer_auth(&michel_token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(synced["status"], "scheduled_for_running_workspace");
    assert_eq!(
        synced["aifm_skills_url"],
        "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/skills/published"
    );
    assert!(!synced["synced_at"].as_str().unwrap().is_empty());
    assert!(synced["audit_seq"].as_i64().unwrap() > 0);
    assert!(!synced["audit_hash"].as_str().unwrap().is_empty());
}

// ============================================================================
// Test 2: UX-30 SPA Fallback & Dashboard CSP
// ============================================================================

#[tokio::test]
async fn ux30_dashboard_spa_fallback_and_csp_are_strict() {
    let dir = private_tempdir();
    let front_dir = dir.path().join("front");
    fs::create_dir_all(front_dir.join("assets")).unwrap();
    fs::write(
        front_dir.join("index.html"),
        "<!doctype html><html><body>OVPT-AI-GUARD-SPA</body></html>",
    )
    .unwrap();
    fs::write(front_dir.join("assets/main.js"), "console.log('ovpt');").unwrap();
    fs::write(dir.path().join("secret.txt"), "TOP-SECRET").unwrap();

    let router = dashboard_router_with_options(
        "http://127.0.0.1:9",
        None,
        front_dir,
        None,
        true,
        DeploymentMode::Kubernetes,
        false,
    )
    .unwrap();
    let (addr, _stop) = start_server(router).await;
    let base = format!("http://{addr}");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();

    for path in [
        "/",
        "/overview",
        "/workspaces",
        "/workspaces/123e4567-e89b-12d3-a456-426614174000/launch",
        "/simulator",
        "/providers",
        "/policies",
    ] {
        let resp = http.get(format!("{base}{path}")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "GET {path}");
        assert_eq!(
            resp.headers().get("cache-control").unwrap(),
            "no-cache",
            "GET {path} cache-control"
        );
        assert_eq!(
            resp.headers().get("strict-transport-security").unwrap(),
            "max-age=31536000; includeSubDomains",
            "GET {path} HSTS"
        );
        let csp = resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("form-action 'self'"), "CSP on {path}: {csp}");
        assert!(csp.contains("font-src 'self'"), "CSP on {path}: {csp}");
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(csp.contains("base-uri 'none'"));
        let body = resp.text().await.unwrap();
        assert!(body.contains("OVPT-AI-GUARD-SPA"), "GET {path} body");

        let head = http.head(format!("{base}{path}")).send().await.unwrap();
        assert_eq!(head.status(), StatusCode::OK, "HEAD {path}");
        assert_eq!(head.headers().get("cache-control").unwrap(), "no-cache");
    }

    // Existing static asset returns 200 with JS content-type.
    let asset = http
        .get(format!("{base}/assets/main.js"))
        .send()
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert!(
        asset
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("javascript")
    );

    // Missing file with extension returns 404 (never index.html).
    for missing in [
        "/assets/missing.js",
        "/styles/none.css",
        "/favicon.ico",
        "/data.json",
    ] {
        let resp = http.get(format!("{base}{missing}")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{missing}");
    }

    // Traversal attempts blocked with 404.
    for trav in ["/%2e%2e/secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt"] {
        let resp = http.get(format!("{base}{trav}")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{trav}");
        assert!(!resp.text().await.unwrap().contains("TOP-SECRET"));
    }

    // Reserved prefixes stay 404/405/503 — NEVER return SPA HTML!
    for reserved in ["/auth/unknown", "/v1/unknown", "/ui-proxy/unknown"] {
        let resp = http.get(format!("{base}{reserved}")).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{reserved}");
        assert!(!resp.text().await.unwrap().contains("OVPT-AI-GUARD-SPA"));
    }
    let readyz = http.get(format!("{base}/readyz")).send().await.unwrap();
    assert_eq!(readyz.status(), StatusCode::SERVICE_UNAVAILABLE, "/readyz");
    assert_eq!(
        readyz
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("application/problem+json")
    );
    assert!(!readyz.text().await.unwrap().contains("OVPT-AI-GUARD-SPA"));
    let unknown_api = http
        .get(format!("{base}/api/v1/does-not-exist"))
        .send()
        .await
        .unwrap();
    assert_ne!(unknown_api.status(), StatusCode::OK);
    assert!(
        !unknown_api
            .text()
            .await
            .unwrap()
            .contains("OVPT-AI-GUARD-SPA")
    );

    // Non-GET/HEAD on SPA path returns 405 Method Not Allowed.
    let post_spa = http.post(format!("{base}/overview")).send().await.unwrap();
    assert_eq!(post_spa.status(), StatusCode::METHOD_NOT_ALLOWED);
}

// ============================================================================
// Test 3: UX-25 Strict RBAC (user vs auditor vs org-admin) & UX-26 Governance
// ============================================================================

#[tokio::test]
async fn ux25_rbac_and_ux26_enterprise_governance_providers_models_policy() {
    let michel = boot_persona_stack(
        "tenant-m306-user",
        "Michel Utilisateur",
        BTreeSet::from([
            HumanCapabilityV1::ReadMetadata,
            HumanCapabilityV1::LaunchSession,
            HumanCapabilityV1::SendSessionMessage,
            HumanCapabilityV1::StopSession,
        ]),
    )
    .await;
    let nicolas = boot_persona_stack(
        "tenant-m306-auditor",
        "Nicolas Auditeur",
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
    let org_admin = boot_persona_stack(
        "tenant-m306-admin",
        "Admin Entreprise",
        HumanCapabilityV1::ALL.into_iter().collect(),
    )
    .await;

    let http = reqwest::Client::builder().no_proxy().build().unwrap();

    let michel_id: Value = http
        .get(format!("{}/api/v1/human/identity", michel.dash_url))
        .bearer_auth(&michel.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let michel_ctx = context_id_for_mode(&michel_id, "personal");

    let nicolas_id: Value = http
        .get(format!("{}/api/v1/human/identity", nicolas.dash_url))
        .bearer_auth(&nicolas.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let nicolas_ctx = context_id_for_mode(&nicolas_id, "administration");

    let admin_id: Value = http
        .get(format!("{}/api/v1/human/identity", org_admin.dash_url))
        .bearer_auth(&org_admin.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let admin_ctx = context_id_for_mode(&admin_id, "administration");

    // --- 1. UX-25: Michel (user / personal) gets 403 on ALL governance/telemetry/egress/admin routes ---
    for path in [
        "/api/v1/human/guard/telemetry?window=24h",
        "/api/v1/human/approvals",
        "/api/v1/human/summary?window=24h",
        "/api/v1/human/egress/policies",
        "/api/v1/human/egress/attempts",
        "/api/v1/human/egress/grants",
        "/api/v1/human/egress/coverage",
        "/api/v1/human/egress/summary",
        "/api/v1/human/admin/providers",
        "/api/v1/human/admin/models",
        "/api/v1/human/admin/workspace-policy",
    ] {
        let resp = http
            .get(format!("{}{path}", michel.dash_url))
            .bearer_auth(&michel.token)
            .header("x-aiguard-context", &michel_ctx)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "user GET {path}");
    }
    for (path, body) in [
        (
            "/api/v1/human/egress/simulate",
            json!({"version":1,"host":"api.github.com","port":443}),
        ),
        (
            "/api/v1/human/policy/simulate",
            json!({"version":1,"kind":"action","action_kind":"file_read","target":"/workspace/README.md"}),
        ),
        (
            "/api/v1/human/policy/explain",
            json!({"version":1,"mode":"general_error","error_message":"denied"}),
        ),
        (
            "/api/v1/human/admin/providers",
            json!({"id":"rogue","display_name":"Rogue","provider_kind":"anthropic","endpoint":"https://api.anthropic.com"}),
        ),
    ] {
        let resp = http
            .post(format!("{}{path}", michel.dash_url))
            .bearer_auth(&michel.token)
            .header("x-aiguard-context", &michel_ctx)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "user POST {path}");
    }

    // Michel CAN read /capabilities (caller_role == "user").
    let michel_caps: Value = http
        .get(format!("{}/api/v1/human/capabilities", michel.dash_url))
        .bearer_auth(&michel.token)
        .header("x-aiguard-context", &michel_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(michel_caps["caller_role"], "user");

    // --- 2. UX-25 + UX-26: Nicolas (auditor) CAN read governance, CANNOT mutate ---
    let aud_providers: Value = http
        .get(format!("{}/api/v1/human/admin/providers", nicolas.dash_url))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(aud_providers["can_manage"], false);
    assert_eq!(aud_providers["items"][0]["id"], "ovpt-c14-relay");
    assert_eq!(
        aud_providers["items"][0]["secret_status"],
        "configured_in_vault"
    );

    let aud_models: Value = http
        .get(format!("{}/api/v1/human/admin/models", nicolas.dash_url))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(aud_models["default_model_id"], "astra-6.3");
    assert_eq!(aud_models["mixed_with_builtin"], false);
    assert_eq!(aud_models["truncated"], false);
    assert_eq!(aud_models["discovery_limit"], 128);
    assert!(aud_models["models"].as_array().unwrap().iter().any(|m| {
        m["id"] == "astra-6.3"
            && m["display_name"] == "Astra 6.3"
            && m["allowed_by_policy"] == true
            && m["is_default"] == true
            && m["model_source"] == "builtin_sovereign"
            && m["capabilities_declared"] == true
            && m["context_window_declared"] == true
    }));

    let aud_policy: Value = http
        .get(format!(
            "{}/api/v1/human/admin/workspace-policy",
            nicolas.dash_url
        ))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(aud_policy["can_manage"], false);
    assert_eq!(aud_policy["can_sync_skills"], false);
    assert_eq!(aud_policy["is_default"], true);
    assert_eq!(
        aud_policy["policy"]["instance_lifecycle_mode"],
        "persistent"
    );
    assert_eq!(aud_policy["policy"]["default_storage_mib"], 512);
    assert_eq!(aud_policy["policy"]["default_model_id"], "astra-6.3");
    assert_eq!(aud_policy["policy"]["aifm_skills_auto_sync"], true);

    // Auditor receives 403 on ALL enterprise governance writes!
    let aud_create_prov = http
        .post(format!("{}/api/v1/human/admin/providers", nicolas.dash_url))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .json(&json!({
            "id": "anthropic-prod",
            "display_name": "Anthropic",
            "provider_kind": "anthropic",
            "endpoint": "https://api.anthropic.com"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(aud_create_prov.status(), StatusCode::FORBIDDEN);

    let aud_patch_prov = http
        .patch(format!(
            "{}/api/v1/human/admin/providers/ovpt-c14-relay",
            nicolas.dash_url
        ))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(aud_patch_prov.status(), StatusCode::FORBIDDEN);

    let aud_put_policy = http
        .put(format!(
            "{}/api/v1/human/admin/workspace-policy",
            nicolas.dash_url
        ))
        .bearer_auth(&nicolas.token)
        .header("x-aiguard-context", &nicolas_ctx)
        .json(&json!({
            "instance_lifecycle_mode": "ephemeral",
            "default_storage_mib": 256,
            "default_idle_sleep_secs": 1800,
            "allowed_model_ids": ["astra-6.3"],
            "default_model_id": "astra-6.3",
            "aifm_skills_auto_sync": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(aud_put_policy.status(), StatusCode::FORBIDDEN);

    // --- 3. UX-26: org-admin creates provider with write-only secret (zero leak!) & patches it ---
    let secret_key = "sk-ant-api03-m306-super-secret-write-only-token-99999";
    let create_resp = http
        .post(format!(
            "{}/api/v1/human/admin/providers",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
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
            "api_key_write_only": secret_key
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let create_raw = create_resp.text().await.unwrap();
    assert!(
        !create_raw.contains(secret_key),
        "write-only secret must NEVER appear in response"
    );
    let create_json: Value = serde_json::from_str(&create_raw).unwrap();
    assert_eq!(create_json["provider"]["id"], "anthropic-prod");
    assert_eq!(
        create_json["provider"]["secret_status"],
        "configured_in_vault"
    );
    assert_eq!(create_json["provider"]["health"], "healthy");
    assert!(
        create_json["provider"]["secret_fingerprint"]
            .as_str()
            .unwrap()
            .starts_with("sha256:")
    );
    assert!(create_json["audit_event_id"].is_string());
    assert!(create_json["audit_hash"].is_string());

    // Confirm secret NEVER touched the SQLite audit file!
    let sqlite_bytes = fs::read(&org_admin.store_path).unwrap();
    assert!(
        !String::from_utf8_lossy(&sqlite_bytes).contains(secret_key),
        "plaintext secret must NEVER be stored in SQLite audit database"
    );

    // GET /admin/providers returns the persisted provider without secret.
    let list_after = http
        .get(format!(
            "{}/api/v1/human/admin/providers",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!list_after.contains(secret_key));
    let list_json: Value = serde_json::from_str(&list_after).unwrap();
    assert_eq!(list_json["can_manage"], true);
    assert!(
        list_json["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "anthropic-prod" && p["secret_status"] == "configured_in_vault")
    );

    // PATCH disables provider and clears secret cleanly.
    let patch_json: Value = http
        .patch(format!(
            "{}/api/v1/human/admin/providers/anthropic-prod",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .json(&json!({ "enabled": false, "clear_secret": true }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patch_json["provider"]["enabled"], false);
    assert_eq!(patch_json["provider"]["secret_status"], "missing");
    assert_eq!(patch_json["provider"]["health"], "disabled");

    // --- 4. UX-26: PUT /admin/workspace-policy validation & persistence ---
    let bad_storage = http
        .put(format!(
            "{}/api/v1/human/admin/workspace-policy",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .json(&json!({
            "instance_lifecycle_mode": "persistent",
            "default_storage_mib": 128,
            "default_idle_sleep_secs": 3600,
            "allowed_model_ids": ["astra-6.3"],
            "default_model_id": "astra-6.3",
            "aifm_skills_auto_sync": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_storage.status(), StatusCode::BAD_REQUEST);

    let updated_policy: Value = http
        .put(format!(
            "{}/api/v1/human/admin/workspace-policy",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .json(&json!({
            "instance_lifecycle_mode": "persistent",
            "default_storage_mib": 256,
            "default_idle_sleep_secs": 1800,
            "allowed_model_ids": ["astra-6.3"],
            "default_model_id": "astra-6.3",
            "aifm_skills_auto_sync": true
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated_policy["policy"]["default_storage_mib"], 256);
    assert_eq!(updated_policy["policy"]["default_idle_sleep_secs"], 1800);
    assert!(updated_policy["audit_event_id"].is_string());

    let reloaded_policy: Value = http
        .get(format!(
            "{}/api/v1/human/admin/workspace-policy",
            org_admin.dash_url
        ))
        .bearer_auth(&org_admin.token)
        .header("x-aiguard-context", &admin_ctx)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reloaded_policy["policy"]["default_storage_mib"], 256);
    assert_eq!(reloaded_policy["policy"]["default_idle_sleep_secs"], 1800);
    assert_eq!(reloaded_policy["can_manage"], true);
    assert_eq!(reloaded_policy["can_sync_skills"], true);
    assert_eq!(reloaded_policy["is_default"], false);
}

// ============================================================================
// Test 4: UX-27 PVC 256-512 Mi, WORKSPACE_DIR, Skills Env, Distroless InitContainer
// ============================================================================

#[test]
fn ux27_pvc_mib_access_modes_zero_secret_env_and_init_container() {
    let ws_id = Uuid::new_v4();
    let record = PersistentWorkspaceRecordV1 {
        schema_version: "aifm.persistent-workspace.v1".into(),
        workspace_id: ws_id,
        installation_id: Uuid::new_v4(),
        tenant_id: Uuid::new_v4(),
        owner_principal_id:
            "oidc:11111111111111111111111111111111:22222222222222222222222222222222".into(),
        owner_display_name: "Michel".into(),
        label: "Espace Comptable".into(),
        state: PersistentWorkspaceStateV1::Running,
        generation: 1,
        runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
        image_digest: IMAGE_DIGEST.into(),
        image_ref: IMAGE_REF.into(),
        volume_name: "aig-pw-ws-test512".into(),
        workload_name: "aig-pw-ws-test512".into(),
        internal_ui_endpoint: None,
        ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
        resources: PersistentWorkspaceResourcesV1 {
            cpu_millicores: 1000,
            memory_mib: 1024,
            storage_gib: 1,
            storage_mib: Some(512),
            pids_limit: 256,
        },
        idle_sleep_secs: 3600,
        ttl_secs: 86_400,
        c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
            relay_url:
                "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/worker-missions/relay"
                    .into(),
            model_profile_id: "sovereign-c14-default".into(),
            mtls_secret_name: Some("worker-mtls".into()),
            guardport_url: "https://gateway.ai-guard.svc.cluster.local:8443".into(),
            return_url: Some("https://ai-guard.qa.k8s.home.arpa/workspaces".into()),
            internal_ui_port: 3000,
            relay_token: None,
        },
        latest_checkpoint_sha256: None,
        latest_checkpoint_bytes: None,
        storage_bytes_used: 0,
        created_at: BASE_NOW,
        updated_at: BASE_NOW,
        last_active_at: BASE_NOW,
        expires_at: BASE_NOW + 86_400,
        killed_at: None,
        kill_reason: None,
        data_workspace_id: None,
        data_workspace_slug: None,
    };

    // 1. PVC emits 512Mi + configurable accessModes (ReadWriteOncePod & ReadWriteOnce).
    let pvc_rwop = build_kubernetes_workspace_pvc_with_access_mode(
        "ai-guard",
        &record,
        "ai-guard-block-rwo",
        PVC_ACCESS_MODE_RWOP,
    );
    assert_eq!(
        pvc_rwop["spec"]["resources"]["requests"]["storage"],
        "512Mi"
    );
    assert_eq!(pvc_rwop["spec"]["accessModes"], json!(["ReadWriteOncePod"]));

    let pvc_rwo = build_kubernetes_workspace_pvc_with_access_mode(
        "ai-guard",
        &record,
        "truenas-nfs-qa",
        PVC_ACCESS_MODE_RWO,
    );
    assert_eq!(pvc_rwo["spec"]["resources"]["requests"]["storage"], "512Mi");
    assert_eq!(pvc_rwo["spec"]["accessModes"], json!(["ReadWriteOnce"]));

    // 2. Zero-Secret worker env includes WORKSPACE_DIR, skills & models URLs and passes zero-secret gate.
    let env = build_zero_secret_worker_env(
        &record,
        Some("https://{workspace}.ws.ai-guard.qa.k8s.home.arpa"),
    )
    .expect("zero-secret worker env must validate");
    assert_eq!(
        env.get("WORKSPACE_DIR").map(String::as_str),
        Some(DEFAULT_WORKSPACE_DIR)
    );
    assert_eq!(
        env.get("UNLEASH_WORKSPACE_DIR").map(String::as_str),
        Some(DEFAULT_WORKSPACE_DIR)
    );
    assert_eq!(
        env.get("UNLEASH_SKILLS_DIR").map(String::as_str),
        Some(DEFAULT_SKILLS_DIR)
    );
    assert_eq!(
        env.get("UNLEASH_AIFM_SKILLS_URL").map(String::as_str),
        Some("https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/skills/published")
    );
    assert_eq!(
        env.get("UNLEASH_MODELS_CATALOG_URL").map(String::as_str),
        Some(
            "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/worker-missions/models"
        )
    );
    assert_eq!(
        env.get("UNLEASH_EMBEDDED_IN_AIGUARD").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        env.get("UNLEASH_ENTERPRISE_POLICY_LOCKED")
            .map(String::as_str),
        Some("true")
    );

    // 3. Distroless initContainer init-workspace-dirs complies with PSS restricted & ephemeral-storage limits.
    let pod = build_kubernetes_workspace_pod(
        "ai-guard",
        &record,
        "unleash-worker",
        "gvisor",
        Some("worker-mtls"),
        "aig-pw-hmac-test",
        Some("https://{workspace}.ws.ai-guard.qa.k8s.home.arpa"),
    )
    .expect("build hardened k8s pod");
    let init_containers = pod["spec"]["initContainers"].as_array().unwrap();
    assert_eq!(init_containers.len(), 1);
    let init = &init_containers[0];
    assert_eq!(init["name"], "init-workspace-dirs");
    assert_eq!(init["image"], IMAGE_REF);
    assert_eq!(init["command"][0], "/usr/local/bin/unleash");
    assert_eq!(init["securityContext"]["runAsNonRoot"], true);
    assert_eq!(init["securityContext"]["readOnlyRootFilesystem"], true);
    assert_eq!(init["securityContext"]["allowPrivilegeEscalation"], false);
    assert_eq!(
        init["securityContext"]["capabilities"]["drop"],
        json!(["ALL"])
    );
    assert_eq!(
        init["securityContext"]["seccompProfile"]["type"],
        "RuntimeDefault"
    );
    assert_eq!(init["resources"]["limits"]["ephemeral-storage"], "64Mi");
}

// ============================================================================
// Test 5: UX-19 Gateway K8s Manifest Hardening
// ============================================================================

#[test]
fn ux19_gateway_manifest_has_startup_probe_prestop_and_ha_annotations() {
    let manifest_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("deploy/kubernetes/homelab/base/gateway.yaml");
    let raw = fs::read_to_string(&manifest_path).expect("read base/gateway.yaml");
    assert!(raw.contains("ovpt.io/ha-tier: \"HA-Warm-Recovery\""));
    assert!(raw.contains("ovpt.io/ha-exemption-reason:"));
    assert!(raw.contains("terminationGracePeriodSeconds: 30"));
    assert!(raw.contains("startupProbe:"));
    assert!(raw.contains("failureThreshold: 30"));
    assert!(raw.contains("preStop:"));
    assert!(raw.contains("seconds: 5"));
    assert!(raw.contains("enableServiceLinks: false"));
    assert!(raw.contains("readOnlyRootFilesystem: true"));
    // Keep M299-B4 runc exception intact (no gvisor on gateway).
    assert!(!raw.contains("runtimeClassName: gvisor"));
}
