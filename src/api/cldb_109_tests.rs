use super::*;
use crate::{
    aifm::{
        AifmClock, AifmMachineIdentity, AifmMachineRole, AifmService,
        PERSISTENT_WORKSPACE_SCHEMA_V1, PersistentWorkspaceBackend,
        PersistentWorkspaceBackendError, PersistentWorkspaceRecordV1,
        persistent_workspaces::{
            CreatePersistentWorkspaceRequestV1, IssueUiTicketRequestV1,
            PersistentWorkspaceActionRequestV1,
        },
    },
    api::gateway_router,
    runtime::kubernetes::{
        DeleteJobOutcome, JobLaunchSpec, KubernetesJobError, MissionRequestPurpose,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation, job::BackendFuture,
    },
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use uuid::Uuid;

const TEST_UI_PROXY_ORIGIN: &str = "https://ws.aiguard.example.test";
const IMAGE_DIGEST: &str =
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IMAGE_REF: &str = "docker.io/dolicorp/unleash-worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE_NOW: i64 = 1_893_500_000;

struct FixedClock;
impl AifmClock for FixedClock {
    fn now_unix(&self) -> i64 {
        BASE_NOW
    }
}

struct NoopMissionBackend;
impl MissionRuntimeBackend for NoopMissionBackend {
    fn cluster_id(&self) -> &str {
        "inmem-test"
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

struct LiveUnleashServer {
    endpoint: String,
    handle: JoinHandle<()>,
}

impl Drop for LiveUnleashServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

fn spawn_mock_unleash() -> Result<LiveUnleashServer, PersistentWorkspaceBackendError> {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| PersistentWorkspaceBackendError::new(format!("bind: {e}"), true))?;
    std_listener
        .set_nonblocking(true)
        .map_err(|e| PersistentWorkspaceBackendError::new(format!("nonblocking: {e}"), true))?;
    let addr = std_listener
        .local_addr()
        .map_err(|e| PersistentWorkspaceBackendError::new(format!("local_addr: {e}"), true))?;
    let listener = TcpListener::from_std(std_listener)
        .map_err(|e| PersistentWorkspaceBackendError::new(format!("tokio listener: {e}"), true))?;
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut byte = [0u8; 1];
                while buf.len() < 16_384 {
                    match stream.read(&mut byte).await {
                        Ok(0) | Err(_) => return,
                        Ok(_) => {
                            buf.push(byte[0]);
                            if buf.ends_with(b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let mut raw_headers = [httparse::EMPTY_HEADER; 48];
                let mut req = httparse::Request::new(&mut raw_headers);
                if !matches!(req.parse(&buf), Ok(httparse::Status::Complete(_))) {
                    return;
                }
                let method = req.method.unwrap_or("GET").to_owned();
                let path = req.path.unwrap_or("/").to_owned();
                let mut content_len: usize = 0;
                for h in req.headers {
                    if h.name.eq_ignore_ascii_case("content-length")
                        && let Ok(v) = std::str::from_utf8(h.value)
                    {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 && stream.read_exact(&mut body).await.is_err() {
                    return;
                }
                let out = if method == "POST" && path == "/api/write" {
                    json!({ "written": String::from_utf8_lossy(&body) }).to_string()
                } else {
                    json!({ "service": "unleash-web", "path": path }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    out.len(),
                    out
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    Ok(LiveUnleashServer {
        endpoint: format!("http://{addr}"),
        handle,
    })
}

#[derive(Default)]
struct InMemoryWorkspaceBackend {
    running: Mutex<HashMap<Uuid, LiveUnleashServer>>,
}

impl PersistentWorkspaceBackend for InMemoryWorkspaceBackend {
    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        _proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        let srv = spawn_mock_unleash()?;
        let ep = srv.endpoint.clone();
        self.running
            .lock()
            .unwrap()
            .insert(record.workspace_id, srv);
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
        _output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
        unreachable!("no checkpoint in test")
    }
    fn kill_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        _remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        self.running.lock().unwrap().remove(&record.workspace_id);
        Ok(false)
    }
}

struct InMemGateway {
    addr: SocketAddr,
    tenant_id: Uuid,
    installation_id: Uuid,
    service: Arc<AifmService>,
    _backend: Arc<InMemoryWorkspaceBackend>,
    state: GatewayState,
    server_task: JoinHandle<()>,
}

impl Drop for InMemGateway {
    fn drop(&mut self) {
        self.server_task.abort();
    }
}

async fn boot_test_gateway() -> InMemGateway {
    let tenant_id = Uuid::new_v4();
    let installation_id = Uuid::new_v4();
    let allowed = HashMap::from([(IMAGE_DIGEST.to_owned(), IMAGE_REF.to_owned())]);
    let service = AifmService::in_memory_for_test(
        tenant_id,
        installation_id,
        allowed,
        Arc::new(NoopMissionBackend),
        Arc::new(FixedClock),
    )
    .expect("in-memory AifmService");
    let backend = Arc::new(InMemoryWorkspaceBackend::default());
    service
        .attach_persistent_workspace_backend(backend.clone())
        .expect("attach backend");
    service
        .attach_ui_proxy_origin(TEST_UI_PROXY_ORIGIN)
        .expect("attach ui_proxy_origin");
    let state = GatewayState::for_ui_proxy_in_memory_for_test(service.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = gateway_router(state.clone());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    InMemGateway {
        addr,
        tenant_id,
        installation_id,
        service,
        _backend: backend,
        state,
        server_task,
    }
}

fn provision_workspace(gw: &InMemGateway) -> (String, String) {
    let op = AifmMachineIdentity {
        credential_id: "op-test".into(),
        principal_id: Uuid::new_v4(),
        tenant_id: gw.tenant_id,
        installation_id: gw.installation_id,
        role: AifmMachineRole::MissionOperator,
        mtls_allowed_identities: Vec::new(),
    };
    let create_req: CreatePersistentWorkspaceRequestV1 = serde_json::from_value(json!({
        "schema_version": PERSISTENT_WORKSPACE_SCHEMA_V1,
        "owner_principal_id": "alice@entreprise-a",
        "owner_display_name": "Alice Martin",
        "label": "Atelier Test",
        "image_digest": IMAGE_DIGEST,
        "runtime_kind": "docker",
        "resources": {
            "cpu_millicores": 1000,
            "memory_mib": 1024,
            "storage_gib": 10,
            "pids_limit": 256
        },
        "idle_sleep_secs": 1800,
        "ttl_secs": 86400,
        "c14_relay_config": {
            "relay_url": "https://engine-v1.ovpt-aifm.svc.cluster.local:8447",
            "model_profile_id": "claude-sonnet-managed",
            "mtls_secret_name": "unleash-worker-mtls",
            "guardport_url": "https://gateway-mtls.ai-guard.svc.cluster.local:8443",
            "return_url": "https://hector.dev.ovpt.test/workspaces",
            "internal_ui_port": 3000
        }
    }))
    .unwrap();
    let ws = gw
        .service
        .create_persistent_workspace(&op, gw.installation_id, create_req)
        .unwrap();
    gw.service
        .start_persistent_workspace(
            &op,
            gw.installation_id,
            ws.workspace_id,
            PersistentWorkspaceActionRequestV1 {
                schema_version: Some(PERSISTENT_WORKSPACE_SCHEMA_V1.to_owned()),
                reason: None,
                data_workspace_id: None,
            },
        )
        .unwrap();
    let ticket = gw
        .service
        .issue_persistent_workspace_ui_ticket(
            &op,
            gw.installation_id,
            ws.workspace_id,
            IssueUiTicketRequestV1 {
                schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.to_owned(),
                owner_principal_id: "alice@entreprise-a".into(),
                owner_display_name: Some("Alice Martin".into()),
                ttl_seconds: Some(60),
                data_workspace_id: None,
            },
            gw.state.kill_switch(),
        )
        .unwrap();
    (ws.workspace_id.to_string(), ticket.ticket)
}

fn extract_host_cookie_value(set_cookie: &str, expected_workspace_id: &str) -> String {
    assert!(set_cookie.starts_with(&format!("{UI_PROXY_COOKIE_NAME}=")));
    assert!(set_cookie.contains(&format!(
        "Path=/ui-proxy/workspaces/{expected_workspace_id}"
    )));
    assert!(set_cookie.contains("Secure"));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    set_cookie
        .split(';')
        .next()
        .unwrap()
        .split_once('=')
        .unwrap()
        .1
        .to_owned()
}

async fn open_workspace_ui(
    client: &reqwest::Client,
    base: &str,
    ws_id: &str,
    ticket: &str,
) -> String {
    let exch_resp = client
        .post(format!("{base}/ui-proxy/workspaces/{ws_id}/_auth/exchange"))
        .header("host", "ws.aiguard.example.test")
        .header("origin", TEST_UI_PROXY_ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header("sec-fetch-mode", "cors")
        .json(&json!({ "ticket": ticket }))
        .send()
        .await
        .unwrap();
    assert_eq!(exch_resp.status(), StatusCode::OK);
    let set_cookie = exch_resp
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap();
    extract_host_cookie_value(set_cookie, ws_id)
}

fn status_line(answer: &[u8]) -> String {
    let text = String::from_utf8_lossy(answer);
    text.lines().next().unwrap_or_default().to_owned()
}

async fn announce_body(addr: SocketAddr, path: &str, extra_headers: &str) -> (TcpStream, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: ws.aiguard.example.test\r\nOrigin: {TEST_UI_PROXY_ORIGIN}\r\n{extra_headers}Content-Length: 100\r\nExpect: 100-continue\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    let mut answer = [0u8; 1024];
    let read = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut answer))
        .await
        .expect("la passerelle ne prend plus la connexion")
        .unwrap();
    (stream, status_line(&answer[..read]))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cldb_109_sans_compte_des_corps_inacheves_ne_coupent_pas_la_passerelle() {
    use crate::http_listener_bounds::{ListenerBounds, serve};

    let gw = boot_test_gateway().await;
    let client = reqwest::Client::new();
    let (ws_id, ticket) = provision_workspace(&gw);
    let bounds = ListenerBounds::new(256, Duration::from_secs(5))
        .unwrap()
        .with_max_pending_headers(64)
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = gateway_router(gw.state.clone());
    let server = tokio::spawn(serve(listener, router, std::future::pending(), bounds));

    let probe_url = format!("http://{addr}/api/v1/status");
    let pod_probe = || async {
        let probe_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        matches!(
            probe_client.get(&probe_url).send().await,
            Ok(resp) if resp.status() == StatusCode::OK
        )
    };
    assert!(pod_probe().await, "témoin : la sonde réussit sans attaque");

    let mut waiting = Vec::new();
    for _ in 0..256 {
        let path = format!("/ui-proxy/workspaces/{}/_auth/exchange", Uuid::new_v4());
        match announce_body(addr, &path, "").await {
            (stream, answer) if answer == "HTTP/1.1 100 Continue" => waiting.push(stream),
            (_, answer) => assert_eq!(answer, "HTTP/1.1 429 Too Many Requests"),
        }
    }
    let alive = pod_probe().await;
    let waited = waiting.len();
    let endings = waiting.into_iter().map(|mut stream| async move {
        let mut answer = Vec::new();
        for _ in 0..5 {
            let _ = stream.write_all(b" ").await;
            let closed = stream.read_to_end(&mut answer);
            let closed = tokio::time::timeout(Duration::from_secs(3), closed).await;
            if closed.is_ok() {
                return Some(status_line(&answer));
            }
        }
        None
    });
    let endings = futures_util::future::join_all(endings).await;
    let held = endings.iter().filter(|ending| ending.is_none()).count();
    assert!(
        alive && waited <= 128 && held == 0,
        "256 clients sans compte annoncent un corps et ne l'envoient pas : {waited} attendus à la fois, sonde du Pod {}, {held} connexions encore retenues après 15 s",
        if alive { "réussie" } else { "en échec" }
    );
    let timed_out = Some("HTTP/1.1 408 Request Timeout".to_owned());
    assert!(endings.iter().all(|ending| *ending == timed_out));

    open_workspace_ui(&client, &format!("http://{addr}"), &ws_id, &ticket).await;
    server.abort();
}

#[tokio::test]
async fn cldb_109_un_envoi_muet_vers_l_atelier_rend_sa_connexion() {
    let gw = boot_test_gateway().await;
    let client = reqwest::Client::new();
    let (ws_id, ticket) = provision_workspace(&gw);
    let base = format!("http://{}", gw.addr);
    let cookie = open_workspace_ui(&client, &base, &ws_id, &ticket).await;
    let path = format!("/ui-proxy/workspaces/{ws_id}/api/write");
    let cookie = format!("Cookie: {UI_PROXY_COOKIE_NAME}={cookie}\r\n");
    let (mut stream, answer) = announce_body(gw.addr, &path, &cookie).await;
    assert_eq!(answer, "HTTP/1.1 100 Continue");

    let mut answer = Vec::new();
    let closed = stream.read_to_end(&mut answer);
    let closed = tokio::time::timeout(Duration::from_secs(15), closed).await;
    assert!(
        closed.is_ok(),
        "envoi muet vers l'atelier : connexion encore retenue après 15 s"
    );
    assert_eq!(status_line(&answer), "HTTP/1.1 408 Request Timeout");
}

#[tokio::test]
async fn cldb_109_un_envoi_lent_de_4_mio_arrive_entier_dans_l_atelier() {
    const MIB: usize = 1024 * 1024;
    let gw = boot_test_gateway().await;
    let client = reqwest::Client::new();
    let (ws_id, ticket) = provision_workspace(&gw);
    let base = format!("http://{}", gw.addr);
    let cookie = open_workspace_ui(&client, &base, &ws_id, &ticket).await;
    let upload = |body: reqwest::Body| {
        client
            .post(format!("{base}/ui-proxy/workspaces/{ws_id}/api/write"))
            .header("host", "ws.aiguard.example.test")
            .header("origin", TEST_UI_PROXY_ORIGIN)
            .header("cookie", format!("{UI_PROXY_COOKIE_NAME}={cookie}"))
            .body(body)
            .send()
    };
    let slow = async_stream::stream! {
        for letter in ["a", "b", "c", "d"] {
            tokio::time::sleep(Duration::from_secs(3)).await;
            yield Ok::<_, std::io::Error>(letter.repeat(MIB));
        }
    };
    let answer = upload(reqwest::Body::wrap_stream(slow)).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK, "envoi lent coupé");
    let stored: Value = answer.json().await.unwrap();
    let sent = ["a", "b", "c", "d"].map(|letter| letter.repeat(MIB));
    assert!(stored["written"] == sent.concat(), "envoi lent altéré");

    let too_big = upload("e".repeat(4 * MIB + 1).into()).await.unwrap();
    assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);
}
