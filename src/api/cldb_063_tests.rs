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
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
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

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use sha2::{Digest, Sha256};

fn browser_navigation(client: &reqwest::Client, url: &str, site: &str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header("host", "ws.aiguard.example.test")
        .header("accept", "text/html,application/xhtml+xml")
        .header("sec-fetch-site", site)
        .header("sec-fetch-mode", "navigate")
        .header("sec-fetch-dest", "document")
}

#[tokio::test]
async fn cldb_063_un_navigateur_ouvre_l_atelier_depuis_une_console_de_tout_site() {
    let gw = boot_test_gateway().await;
    let client = reqwest::Client::new();
    let base = format!("http://{}", gw.addr);
    let (ws_id, ticket) = provision_workspace(&gw);
    let root = format!("{base}/ui-proxy/workspaces/{ws_id}/");
    let page_url = format!("{root}_auth/exchange");

    let mut pages = Vec::new();
    for site in ["same-site", "cross-site", "none"] {
        let navigation = browser_navigation(&client, &page_url, site);
        pages.push(navigation.send().await.unwrap());
    }
    let statuses: Vec<_> = pages.iter().map(|page| page.status().as_u16()).collect();
    assert_eq!(
        statuses,
        [200, 200, 200],
        "la passerelle refuse le navigateur qu'une console envoie vers l'atelier"
    );
    for page in pages {
        assert!(page.headers().get("set-cookie").is_none());
        assert_eq!(page.headers()["cache-control"], "no-store");
        assert_eq!(page.headers()["referrer-policy"], "no-referrer");
        let csp = page.headers()["content-security-policy"].clone();
        let csp = csp.to_str().unwrap();
        let html = page.text().await.unwrap();
        for tag in ["script", "style"] {
            let (_, rest) = html.split_once(&format!("<{tag}>")).unwrap();
            let (inline, _) = rest.split_once(&format!("</{tag}>")).unwrap();
            let hash = BASE64_STANDARD.encode(Sha256::digest(inline));
            let source = format!("{tag}-src 'sha256-{hash}';");
            assert!(csp.contains(&source), "{source} absent de {csp}");
        }
        for closed in ["default-src", "form-action", "frame-ancestors"] {
            let closed = format!("{closed} 'none'");
            assert!(csp.contains(&closed), "{closed} absent de {csp}");
        }
        assert!(
            !html.contains(&ws_id),
            "la page doit rester la même pour tous"
        );
    }

    let cookie = open_workspace_ui(&client, &base, &ws_id, &ticket).await;
    let workspace = browser_navigation(&client, &root, "same-origin")
        .header("cookie", format!("{UI_PROXY_COOKIE_NAME}={cookie}"))
        .send()
        .await
        .unwrap();
    assert_eq!(workspace.status(), StatusCode::OK);
    assert_eq!(workspace.json::<Value>().await.unwrap()["path"], "/");
}

#[tokio::test]
async fn cldb_063_l_echange_du_ticket_reste_reserve_a_l_origine_de_l_atelier() {
    let gw = boot_test_gateway().await;
    let client = reqwest::Client::new();
    let base = format!("http://{}", gw.addr);
    let (ws_id, ticket) = provision_workspace(&gw);
    let root = format!("{base}/ui-proxy/workspaces/{ws_id}/");
    let exchange = format!("{root}_auth/exchange");

    // Any query string (including empty `?` or `?foo=bar` or `?ticket=`) must return 405.
    for q in [format!("?ticket={ticket}"), "?".into(), "?foo=bar".into()] {
        let url = if q == "?" {
            format!("{exchange}?")
        } else {
            format!("{exchange}{q}")
        };
        let status = browser_navigation(&client, &url, "same-site")
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "query={q}");
    }
    let refused = [
        browser_navigation(&client, &root, "cross-site"),
        browser_navigation(&client, &format!("{root}assets/app.js"), "cross-site"),
        client.get(&exchange).header("host", "aiguard.example.test"),
        browser_navigation(&client, &exchange, "same-site")
            .header("origin", "https://console.example.test"),
    ];
    for request in refused {
        let status = request.send().await.unwrap().status();
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    for (origin, site) in [
        (TEST_UI_PROXY_ORIGIN, "cross-site"),
        (TEST_UI_PROXY_ORIGIN, "same-site"),
        ("https://console.example.test", "same-site"),
        ("null", "cross-site"),
    ] {
        let forced = client
            .post(&exchange)
            .header("host", "ws.aiguard.example.test")
            .header("origin", origin)
            .header("sec-fetch-site", site)
            .header("sec-fetch-mode", "navigate")
            .json(&json!({ "ticket": ticket }))
            .send()
            .await
            .unwrap();
        assert_eq!(forced.status(), StatusCode::FORBIDDEN, "{origin} {site}");
    }
    open_workspace_ui(&client, &base, &ws_id, &ticket).await;
}
