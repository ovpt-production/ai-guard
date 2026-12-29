use super::*;
use crate::runtime::kubernetes::Transport;
use axum::{
    Json, Router,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    routing::get,
};
use base64::Engine;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct RelayFakeK8s {
    secrets: BTreeMap<String, Value>,
    pods: BTreeMap<String, Value>,
    pvcs: BTreeMap<String, Value>,
    netpols: BTreeMap<String, Value>,
    deleted_secrets: Vec<String>,
}

async fn spawn_relay_fake_k8s(
    st: Arc<Mutex<RelayFakeK8s>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/apis/node.k8s.io/v1/runtimeclasses/{name}",
            get(|| async {
                (
                    StatusCode::OK,
                    Json(json!({
                        "apiVersion": "node.k8s.io/v1",
                        "kind": "RuntimeClass",
                        "metadata": { "name": "gvisor" },
                        "handler": "runsc"
                    })),
                )
            }),
        )
        .route(
            "/apis/storage.k8s.io/v1/storageclasses/{name}",
            get(|| async {
                (
                    StatusCode::OK,
                    Json(json!({
                        "apiVersion": "storage.k8s.io/v1",
                        "kind": "StorageClass",
                        "metadata": {
                            "name": "ws-erasing",
                            "labels": { "ovtp.io/purpose": "ai-guard-workspaces" }
                        },
                        "provisioner": "zfs.csi.openebs.io",
                        "reclaimPolicy": "Delete"
                    })),
                )
            }),
        )
        .route(
            "/apis/networking.k8s.io/v1/namespaces/{ns}/networkpolicies",
            get(|| async { (StatusCode::OK, Json(json!({ "items": [] }))) }).post(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().netpols.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/persistentvolumeclaims",
            axum::routing::post(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().pvcs.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/persistentvolumeclaims/{name}",
            get(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().pvcs.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/secrets",
            axum::routing::post(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().secrets.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/secrets/{name}",
            get(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().secrets.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    let mut g = st.lock().unwrap();
                    g.deleted_secrets.push(name.clone());
                    if g.secrets.remove(&name).is_some() {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/pods",
            axum::routing::post(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>, Json(mut body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    body["status"] = json!({
                        "phase": "Running",
                        "podIP": "10.42.0.88",
                        "conditions": [{ "type": "Ready", "status": "True" }]
                    });
                    st.lock().unwrap().pods.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/pods/{name}",
            get(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().pods.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<RelayFakeK8s>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    if st.lock().unwrap().pods.remove(&name).is_some() {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .with_state(st);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

#[tokio::test]
async fn cldb_194_c14_relay_token_zero_log_zero_env_mounted_0400_and_purged_on_pause() {
    let secret_token = "c14pw1.eyJ2Ijoib3ZwdC5jMTQtcHctcmVsYXkudjEifQ.0123456789abcdef"; // gitleaks:allow
    let cfg_json = json!({
        "relay_url": "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/engine/v1/workspaces/unleash/ws-1/c14-relay",
        "model_profile_id": "claude-sonnet-managed",
        "mtls_secret_name": "unleash-worker-mtls",
        "guardport_url": "https://gateway-mtls.ai-guard.svc.cluster.local:8443",
        "internal_ui_port": 3000,
        "relay_token": secret_token
    });
    let cfg: PersistentWorkspaceC14RelayConfigV1 = serde_json::from_value(cfg_json).expect(
        "CLDB-194: C14RelayConfigV1 must accept optional relay_token under deny_unknown_fields",
    );
    cfg.validate()
        .expect("CLDB-194: valid relay_token must pass validation");

    // Zero-log / zero-API-leak: neither JSON serialization nor Debug may contain the token!
    let serialized = serde_json::to_string(&cfg).unwrap();
    assert!(
        !serialized.contains(secret_token) && !serialized.contains("relay_token"),
        "CLDB-194: relay_token MUST NOT be serialized in public JSON: {serialized}"
    );
    let debugged = format!("{cfg:?}");
    assert!(
        !debugged.contains(secret_token) && debugged.contains("REDACTED"),
        "CLDB-194: Debug formatting must redact relay_token, got {debugged}"
    );

    // Invalid relay_token values must fail validation closed.
    for bad in ["", "   ", "bad token\nwith-newline", "has\0nul"] {
        let bad_cfg: PersistentWorkspaceC14RelayConfigV1 = serde_json::from_value(json!({
            "relay_url": "https://engine-v1.invalid:8447/c14-relay",
            "model_profile_id": "claude-sonnet-managed",
            "guardport_url": "https://guardport.invalid:8443",
            "internal_ui_port": 3000,
            "relay_token": bad
        }))
        .unwrap();
        assert!(
            bad_cfg.validate().is_err(),
            "CLDB-194: invalid relay_token {bad:?} must fail validation"
        );
    }

    let ws_id = Uuid::new_v4();
    let tenant_id = Uuid::new_v4();
    let inst_id = Uuid::new_v4();
    let record = PersistentWorkspaceRecordV1 {
        schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
        workspace_id: ws_id,
        installation_id: inst_id,
        tenant_id,
        data_workspace_id: None,
        data_workspace_slug: None,
        owner_principal_id: "alice@tenant".into(),
        owner_display_name: "Alice".into(),
        label: "ws-c14".into(),
        state: PersistentWorkspaceStateV1::Provisioning,
        generation: 1,
        runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
        image_digest: format!("sha256:{}", "a".repeat(64)),
        image_ref: format!("registry.invalid/unleash@sha256:{}", "a".repeat(64)),
        volume_name: "aig-pw-vol-c14".into(),
        workload_name: "aig-pw-wl-c14".into(),
        internal_ui_endpoint: None,
        ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
        resources: PersistentWorkspaceResourcesV1::default(),
        idle_sleep_secs: 1800,
        ttl_secs: 86_400,
        c14_relay_config: cfg,
        latest_checkpoint_sha256: None,
        latest_checkpoint_bytes: None,
        storage_bytes_used: 0,
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000,
        last_active_at: 1_700_000_000,
        expires_at: 1_700_086_400,
        killed_at: None,
        kill_reason: None,
    };

    // Zero-env: worker env exposes ONLY the file path UNLEASH_C14_RELAY_TOKEN_FILE, never the token value.
    let env = build_zero_secret_worker_env(&record, Some("https://ws.example.invalid")).unwrap();
    assert_eq!(
        env.get("UNLEASH_C14_RELAY_TOKEN_FILE").map(String::as_str),
        Some("/run/secrets/c14-relay.token"),
        "CLDB-194: worker env must expose UNLEASH_C14_RELAY_TOKEN_FILE=/run/secrets/c14-relay.token"
    );
    for v in env.values() {
        assert!(
            !v.contains(secret_token),
            "CLDB-194: worker env leaked raw relay_token!"
        );
    }

    // Store persistence: public get/list redact relay_token, while internal with_hmac_key keeps it for start.
    let store = crate::aifm::store::AifmStore::open_in_memory_for_test(
        inst_id,
        tenant_id,
        r#"{"allowed_argv":[["/usr/local/bin/unleash-worker"]]}"#,
        &"a".repeat(64),
        1_700_000_000,
        crate::redaction::Redactor::new(vec![]),
    )
    .unwrap();
    let created = store
        .create_persistent_workspace(&record, &[0x44u8; 32], "alice@tenant", None, 1_700_000_000)
        .unwrap();
    assert!(!format!("{created:?}").contains(secret_token));
    let public_get = store
        .get_persistent_workspace(inst_id, tenant_id, ws_id)
        .unwrap()
        .unwrap();
    assert!(!format!("{public_get:?}").contains("REDACTED"));
    let (internal_rec, hmac_key) = store
        .get_persistent_workspace_with_hmac_key(inst_id, tenant_id, ws_id)
        .unwrap()
        .unwrap();
    assert!(
        format!("{internal_rec:?}").contains("REDACTED"),
        "CLDB-194: internal store load must retain relay_token for start_workspace"
    );

    // K8s Secret + Pod mount + Purge on pause.
    let fake = Arc::new(Mutex::new(RelayFakeK8s::default()));
    let (endpoint, srv) = spawn_relay_fake_k8s(Arc::clone(&fake)).await;
    let backend = Arc::new(
        KubernetesPersistentWorkspaceBackend::from_transport(
            Arc::new(Transport::new_test_loopback(endpoint)),
            "ai-guard".into(),
            "ws-erasing".into(),
            "unleash-worker".into(),
            "gvisor".into(),
            Some("unleash-worker-mtls".into()),
        )
        .with_ready_timeouts(Duration::from_secs(2), Duration::from_millis(10)),
    );
    let b1 = Arc::clone(&backend);
    let rec1 = internal_rec.clone();
    tokio::task::spawn_blocking(move || b1.start_workspace(&rec1, &hmac_key).unwrap())
        .await
        .unwrap();

    {
        let g = fake.lock().unwrap();
        let sec = &g.secrets["aig-pw-wl-c14-hmac"];
        let b64 = sec["data"]["c14-relay.token"]
            .as_str()
            .expect("CLDB-194: Secret must contain base64 c14-relay.token");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), secret_token);

        let pod = &g.pods["aig-pw-wl-c14"];
        let mounts = pod["spec"]["containers"][0]["volumeMounts"]
            .as_array()
            .unwrap();
        let relay_mount = mounts
            .iter()
            .find(|m| m["mountPath"] == "/run/secrets/c14-relay.token")
            .expect("CLDB-194: Pod must mount /run/secrets/c14-relay.token");
        assert_eq!(relay_mount["subPath"], json!("c14-relay.token"));
        assert_eq!(relay_mount["readOnly"], json!(true));
        let pod_str = serde_json::to_string(pod).unwrap();
        assert!(
            !pod_str.contains(secret_token),
            "CLDB-194: raw relay_token must never appear in Pod spec/env/annotations"
        );
    }

    // Pause MUST purge the workspace Secret containing c14-relay.token!
    let b2 = Arc::clone(&backend);
    let rec2 = internal_rec.clone();
    tokio::task::spawn_blocking(move || b2.pause_workspace(&rec2).unwrap())
        .await
        .unwrap();
    {
        let g = fake.lock().unwrap();
        assert!(
            !g.secrets.contains_key("aig-pw-wl-c14-hmac")
                && g.deleted_secrets.contains(&"aig-pw-wl-c14-hmac".to_owned()),
            "CLDB-194: pause_workspace MUST purge workspace Secret aig-pw-wl-c14-hmac"
        );
    }
    srv.abort();
}
