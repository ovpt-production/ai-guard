use super::*;
use crate::{
    aifm::{AifmClock, AifmService},
    guard_v1::kill_switch::KillSwitchCoordinator,
    runtime::kubernetes::{
        DeleteJobOutcome, JobLaunchSpec, KubernetesJobError, MissionRequestPurpose,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation, Transport, job::BackendFuture,
    },
};
use axum::{
    Json, Router,
    extract::{Path as AxumPath, Query, State},
    http::StatusCode,
    routing::get,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

struct FixedClock;
impl AifmClock for FixedClock {
    fn now_unix(&self) -> i64 {
        1_700_000_000
    }
}

struct DummyMissionBackend;
impl MissionRuntimeBackend for DummyMissionBackend {
    fn cluster_id(&self) -> &str {
        "cldb-189"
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
    fn get_job_for<'a>(
        &'a self,
        _: MissionRequestPurpose,
        _: &'a str,
    ) -> BackendFuture<'a, Option<ObservedJob>> {
        Box::pin(async { Ok(None) })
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
struct FakeK8sStore {
    pods: BTreeMap<String, Value>,
    pvcs: BTreeMap<String, Value>,
    netpols: BTreeMap<String, Value>,
    secrets: BTreeMap<String, Value>,
    secret_list_calls: usize,
}

fn matches_label_selector(item: &Value, selector: Option<&str>) -> bool {
    let Some(raw) = selector.filter(|s| !s.is_empty()) else {
        return true;
    };
    let labels = item["metadata"]["labels"].as_object();
    for pair in raw.split(',') {
        let Some((k, v)) = pair.split_once('=') else {
            return false;
        };
        let actual = labels.and_then(|m| m.get(k)).and_then(Value::as_str);
        if actual != Some(v) {
            return false;
        }
    }
    true
}

fn filter_items(map: &BTreeMap<String, Value>, selector: Option<&str>) -> Value {
    let items: Vec<Value> = map
        .values()
        .filter(|v| matches_label_selector(v, selector))
        .cloned()
        .collect();
    json!({ "apiVersion": "v1", "kind": "List", "items": items })
}

async fn start_fake_k8s_server(
    store: Arc<Mutex<FakeK8sStore>>,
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
            "/api/v1/namespaces/{ns}/pods",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 Query(q): Query<HashMap<String, String>>| async move {
                    let g = st.lock().unwrap();
                    (
                        StatusCode::OK,
                        Json(filter_items(
                            &g.pods,
                            q.get("labelSelector").map(String::as_str),
                        )),
                    )
                },
            )
            .post(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>, Json(mut body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    body["status"] = json!({
                        "phase": "Running",
                        "podIP": "10.42.0.55",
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
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().pods.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    let removed = st.lock().unwrap().pods.remove(&name).is_some();
                    if removed {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/persistentvolumeclaims",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 Query(q): Query<HashMap<String, String>>| async move {
                    let g = st.lock().unwrap();
                    (
                        StatusCode::OK,
                        Json(filter_items(
                            &g.pvcs,
                            q.get("labelSelector").map(String::as_str),
                        )),
                    )
                },
            )
            .post(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().pvcs.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/persistentvolumeclaims/{name}",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().pvcs.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    let removed = st.lock().unwrap().pvcs.remove(&name).is_some();
                    if removed {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .route(
            "/apis/networking.k8s.io/v1/namespaces/{ns}/networkpolicies",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 Query(q): Query<HashMap<String, String>>| async move {
                    let g = st.lock().unwrap();
                    (
                        StatusCode::OK,
                        Json(filter_items(
                            &g.netpols,
                            q.get("labelSelector").map(String::as_str),
                        )),
                    )
                },
            )
            .post(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().netpols.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/apis/networking.k8s.io/v1/namespaces/{ns}/networkpolicies/{name}",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().netpols.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    let removed = st.lock().unwrap().netpols.remove(&name).is_some();
                    if removed {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/secrets",
            // M299-B5 / OPUS-112 invariant: `list secrets` is FORBIDDEN (403) in least-privilege RBAC.
            get(|State(st): State<Arc<Mutex<FakeK8sStore>>>| async move {
                st.lock().unwrap().secret_list_calls += 1;
                (
                    StatusCode::FORBIDDEN,
                    Json(json!({"kind": "Status", "status": "Failure", "code": 403, "reason": "Forbidden"})),
                )
            })
            .post(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>, Json(body): Json<Value>| async move {
                    let name = body["metadata"]["name"].as_str().unwrap().to_owned();
                    st.lock().unwrap().secrets.insert(name, body.clone());
                    (StatusCode::CREATED, Json(body))
                },
            ),
        )
        .route(
            "/api/v1/namespaces/{ns}/secrets/{name}",
            get(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    match st.lock().unwrap().secrets.get(&name).cloned() {
                        Some(v) => (StatusCode::OK, Json(v)),
                        None => (StatusCode::NOT_FOUND, Json(json!({"code": 404}))),
                    }
                },
            )
            .delete(
                |State(st): State<Arc<Mutex<FakeK8sStore>>>,
                 AxumPath((_, name)): AxumPath<(String, String)>| async move {
                    let removed = st.lock().unwrap().secrets.remove(&name).is_some();
                    if removed {
                        (StatusCode::OK, Json(json!({"status": "Success"})))
                    } else {
                        (StatusCode::NOT_FOUND, Json(json!({"code": 404})))
                    }
                },
            ),
        )
        .with_state(store);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

fn make_record(
    installation_id: Uuid,
    tenant_id: Uuid,
    ws_id: Uuid,
    tag: &str,
) -> PersistentWorkspaceRecordV1 {
    PersistentWorkspaceRecordV1 {
        schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
        workspace_id: ws_id,
        installation_id,
        tenant_id,
        data_workspace_id: None,
        data_workspace_slug: None,
        owner_principal_id: "alice@tenant-a".into(),
        owner_display_name: "Alice".into(),
        label: format!("ws-{tag}"),
        state: PersistentWorkspaceStateV1::Running,
        generation: 1,
        runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
        image_digest: format!("sha256:{}", "a".repeat(64)),
        image_ref: format!(
            "registry.k8s.home.arpa/dev/unleash@sha256:{}",
            "a".repeat(64)
        ),
        volume_name: format!("aig-pw-vol-{tag}"),
        workload_name: format!("aig-pw-wl-{tag}"),
        internal_ui_endpoint: None,
        ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
        resources: PersistentWorkspaceResourcesV1 {
            cpu_millicores: 1000,
            memory_mib: 1024,
            storage_gib: 10,
            storage_mib: None,
            pids_limit: 256,
        },
        idle_sleep_secs: 1800,
        ttl_secs: 86400,
        c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
            relay_url: "https://relay.invalid:8447".into(),
            model_profile_id: "claude-sonnet-managed".into(),
            mtls_secret_name: None,
            guardport_url: "https://guardport.invalid:8443".into(),
            return_url: None,
            internal_ui_port: 3000,
            relay_token: None,
        },
        latest_checkpoint_sha256: None,
        latest_checkpoint_bytes: None,
        storage_bytes_used: 0,
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000,
        last_active_at: 1_700_000_000,
        expires_at: 1_700_086_400,
        killed_at: None,
        kill_reason: None,
    }
}

#[tokio::test]
async fn cldb_189_orphan_scan_discovers_and_cleans_labeled_and_legacy_netpols_and_secrets_and_respects_retained_pvcs()
 {
    let k8s_store = Arc::new(Mutex::new(FakeK8sStore::default()));
    let (endpoint, server) = start_fake_k8s_server(Arc::clone(&k8s_store)).await;

    let transport = Arc::new(Transport::new_test_loopback(endpoint));
    let backend = Arc::new(
        KubernetesPersistentWorkspaceBackend::from_transport(
            transport,
            "ai-guard".into(),
            "ws-erasing".into(),
            "unleash-worker".into(),
            "gvisor".into(),
            None,
        )
        .with_ready_timeouts(Duration::from_secs(2), Duration::from_millis(10)),
    );

    let tenant_id = Uuid::new_v4();
    let installation_id = Uuid::new_v4();
    let active_id = Uuid::new_v4();
    let orphan_id = Uuid::new_v4();
    let retained_killed_id = Uuid::new_v4();
    let legacy_orphan_id = Uuid::new_v4();

    let active_rec = make_record(installation_id, tenant_id, active_id, "active");
    let orphan_rec = make_record(installation_id, tenant_id, orphan_id, "orphan");
    let retained_rec = make_record(installation_id, tenant_id, retained_killed_id, "kept");

    let b_clone = Arc::clone(&backend);
    let active_clone = active_rec.clone();
    let orphan_clone = orphan_rec.clone();
    let retained_clone = retained_rec.clone();
    tokio::task::spawn_blocking(move || {
        b_clone.start_workspace(&active_clone, &[1u8; 32]).unwrap();
        b_clone.start_workspace(&orphan_clone, &[2u8; 32]).unwrap();
        b_clone
            .start_workspace(&retained_clone, &[3u8; 32])
            .unwrap();
    })
    .await
    .unwrap();

    {
        let g = k8s_store.lock().unwrap();
        for (kind, doc) in [
            ("Pod", &g.pods["aig-pw-wl-active"]),
            ("PVC", &g.pvcs["aig-pw-vol-active"]),
            ("NetworkPolicy", &g.netpols["aig-pw-wl-active-netpol"]),
            ("Secret", &g.secrets["aig-pw-wl-active-hmac"]),
        ] {
            assert_eq!(
                doc["metadata"]["labels"]["ai-guard.ovpt.io/component"].as_str(),
                Some("persistent-unleash-workspace"),
                "CLDB-189: {kind} created by start_workspace must carry ai-guard.ovpt.io/component=persistent-unleash-workspace"
            );
            assert_eq!(
                doc["metadata"]["labels"]["ai-guard.ovpt.io/tenant-id"].as_str(),
                Some(tenant_id.to_string().as_str()),
                "CLDB-189: {kind} created by start_workspace must carry ai-guard.ovpt.io/tenant-id"
            );
        }
    }

    k8s_store.lock().unwrap().pods.remove("aig-pw-wl-orphan");

    {
        let mut g = k8s_store.lock().unwrap();
        g.netpols.insert(
            "aig-pw-wl-legacy-netpol".into(),
            json!({
                "apiVersion": "networking.k8s.io/v1",
                "kind": "NetworkPolicy",
                "metadata": {
                    "name": "aig-pw-wl-legacy-netpol",
                    "namespace": "ai-guard",
                    "labels": {
                        "app.kubernetes.io/managed-by": "ai-guard",
                        "ai-guard.ovpt.io/workspace-id": legacy_orphan_id.to_string()
                    }
                }
            }),
        );
        g.secrets.insert(
            "aig-pw-wl-legacy-hmac".into(),
            json!({
                "apiVersion": "v1",
                "kind": "Secret",
                "metadata": {
                    "name": "aig-pw-wl-legacy-hmac",
                    "namespace": "ai-guard",
                    "labels": {
                        "app.kubernetes.io/managed-by": "ai-guard",
                        "ai-guard.ovpt.io/workspace-id": legacy_orphan_id.to_string()
                    }
                }
            }),
        );
    }

    let service = AifmService::in_memory_for_test(
        tenant_id,
        installation_id,
        HashMap::new(),
        Arc::new(DummyMissionBackend),
        Arc::new(FixedClock),
    )
    .unwrap();
    service
        .attach_persistent_workspace_backend(
            Arc::clone(&backend) as Arc<dyn PersistentWorkspaceBackend>
        )
        .unwrap();
    service
        .store()
        .create_persistent_workspace(
            &active_rec,
            &[1u8; 32],
            "alice@tenant-a",
            None,
            1_700_000_000,
        )
        .unwrap();
    service
        .store()
        .create_persistent_workspace(
            &retained_rec,
            &[3u8; 32],
            "alice@tenant-a",
            None,
            1_700_000_000,
        )
        .unwrap();

    let ks = KillSwitchCoordinator::new();
    let svc_kill = Arc::clone(&service);
    let kill_resp = tokio::task::spawn_blocking(move || {
        svc_kill
            .kill_persistent_workspace_for_human(
                tenant_id,
                retained_killed_id,
                "alice@tenant-a",
                Some("alice@tenant-a"),
                "keep volume for later inspection",
                false,
                &ks,
                &|_, _| true,
            )
            .unwrap()
    })
    .await
    .unwrap();
    assert!(!kill_resp.volume_removed);

    let svc_scan = Arc::clone(&service);
    let report = tokio::task::spawn_blocking(move || {
        svc_scan
            .scan_and_reconcile_orphaned_k8s_resources()
            .unwrap()
    })
    .await
    .unwrap();

    assert_eq!(
        k8s_store.lock().unwrap().secret_list_calls,
        0,
        "M299-B5 / OPUS-112: orphan scan MUST NEVER call GET /secrets (list secrets)"
    );
    assert!(
        report
            .cleaned_network_policies
            .contains(&"aig-pw-wl-orphan-netpol".to_owned()),
        "CLDB-189: orphan NetworkPolicy must be discovered and deleted, got report={report:?}"
    );
    assert!(
        report
            .cleaned_secrets
            .contains(&"aig-pw-wl-orphan-hmac".to_owned()),
        "CLDB-189: orphan HMAC Secret must be discovered and deleted via candidate_secrets without list secrets, got report={report:?}"
    );
    assert!(
        report
            .cleaned_network_policies
            .contains(&"aig-pw-wl-legacy-netpol".to_owned()),
        "CLDB-189: legacy unlabeled orphan NetworkPolicy must also be discovered and deleted, got report={report:?}"
    );
    assert!(
        report
            .cleaned_secrets
            .contains(&"aig-pw-wl-legacy-hmac".to_owned()),
        "CLDB-189: legacy unlabeled orphan Secret must also be discovered and deleted via candidate_secrets, got report={report:?}"
    );
    assert!(
        report.orphan_pvcs.contains(&"aig-pw-vol-orphan".to_owned()),
        "CLDB-189: truly orphaned PVC must still be reported"
    );
    assert!(
        !report.orphan_pvcs.contains(&"aig-pw-vol-kept".to_owned()),
        "CLDB-189: intentionally retained PVC of a killed workspace must NOT be reported as orphan, got {:?}",
        report.orphan_pvcs
    );

    {
        let g = k8s_store.lock().unwrap();
        assert!(g.pods.contains_key("aig-pw-wl-active"));
        assert!(g.pvcs.contains_key("aig-pw-vol-active"));
        assert!(g.netpols.contains_key("aig-pw-wl-active-netpol"));
        assert!(g.secrets.contains_key("aig-pw-wl-active-hmac"));
        assert!(!g.netpols.contains_key("aig-pw-wl-orphan-netpol"));
        assert!(!g.secrets.contains_key("aig-pw-wl-orphan-hmac"));
        assert!(!g.netpols.contains_key("aig-pw-wl-legacy-netpol"));
        assert!(!g.secrets.contains_key("aig-pw-wl-legacy-hmac"));
        assert!(g.pvcs.contains_key("aig-pw-vol-kept"));
    }

    let active_set = HashSet::from([active_id]);
    let b2 = Arc::clone(&backend);
    let report2 =
        tokio::task::spawn_blocking(move || b2.scan_and_reconcile_orphans(&active_set).unwrap())
            .await
            .unwrap();
    assert!(report2.orphan_network_policies.is_empty());
    assert!(report2.orphan_secrets.is_empty());
    assert_eq!(k8s_store.lock().unwrap().secret_list_calls, 0);

    // Concurrent-start race guard (`recheck_active`): a workspace absent from the initial
    // snapshot but present when `recheck_active` runs before DELETE must NOT be cleaned up.
    let racing_id = Uuid::new_v4();
    {
        let mut g = k8s_store.lock().unwrap();
        g.netpols.insert(
            "aig-pw-wl-racing-netpol".into(),
            json!({
                "apiVersion": "networking.k8s.io/v1",
                "kind": "NetworkPolicy",
                "metadata": {
                    "name": "aig-pw-wl-racing-netpol",
                    "namespace": "ai-guard",
                    "labels": {
                        "app.kubernetes.io/managed-by": "ai-guard",
                        "ai-guard.ovpt.io/component": "persistent-unleash-workspace",
                        "ai-guard.ovpt.io/workspace-id": racing_id.to_string()
                    }
                }
            }),
        );
        g.secrets.insert(
            "aig-pw-wl-racing-hmac".into(),
            json!({
                "apiVersion": "v1",
                "kind": "Secret",
                "metadata": {
                    "name": "aig-pw-wl-racing-hmac",
                    "namespace": "ai-guard",
                    "labels": {
                        "app.kubernetes.io/managed-by": "ai-guard",
                        "ai-guard.ovpt.io/component": "persistent-unleash-workspace",
                        "ai-guard.ovpt.io/workspace-id": racing_id.to_string()
                    }
                }
            }),
        );
    }
    let b3 = Arc::clone(&backend);
    let initial_active = HashSet::from([active_id]);
    let refreshed_active = HashSet::from([active_id, racing_id]);
    let report3 = tokio::task::spawn_blocking(move || {
        let empty = HashSet::new();
        b3.scan_and_reconcile_orphans_with_context(&initial_active, &empty, &|| {
            refreshed_active.clone()
        })
        .unwrap()
    })
    .await
    .unwrap();
    assert!(
        !report3
            .cleaned_network_policies
            .contains(&"aig-pw-wl-racing-netpol".to_owned())
    );
    assert!(
        !report3
            .cleaned_secrets
            .contains(&"aig-pw-wl-racing-hmac".to_owned())
    );
    {
        let g = k8s_store.lock().unwrap();
        assert!(g.netpols.contains_key("aig-pw-wl-racing-netpol"));
        assert!(g.secrets.contains_key("aig-pw-wl-racing-hmac"));
        assert_eq!(g.secret_list_calls, 0);
    }

    server.abort();
}
