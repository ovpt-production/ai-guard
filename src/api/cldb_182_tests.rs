use super::*;
use crate::{
    aifm::{AifmClock, AifmService},
    runtime::kubernetes::{
        DeleteJobOutcome, JobLaunchSpec, KubernetesJobError, MissionRequestPurpose,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation, job::BackendFuture,
    },
};
use std::collections::HashMap;
use tokio::net::TcpListener;

struct FixedClock;
impl AifmClock for FixedClock {
    fn now_unix(&self) -> i64 {
        1_700_000_000
    }
}

struct DummyMissionBackend;
impl MissionRuntimeBackend for DummyMissionBackend {
    fn cluster_id(&self) -> &str {
        "cldb-182"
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

fn test_service_and_session(endpoint: &str) -> (Arc<AifmService>, VerifiedUiProxySessionV1) {
    let tenant_id = Uuid::new_v4();
    let installation_id = Uuid::new_v4();
    let workspace_id = Uuid::new_v4();
    let service = AifmService::in_memory_for_test(
        tenant_id,
        installation_id,
        HashMap::new(),
        Arc::new(DummyMissionBackend),
        Arc::new(FixedClock),
    )
    .expect("in-memory AifmService");
    let session = VerifiedUiProxySessionV1 {
        session_id: Uuid::new_v4(),
        workspace_id,
        installation_id,
        tenant_id,
        owner_principal_id: "alice@tenant-a".into(),
        owner_display_name: "Alice".into(),
        generation: 1,
        internal_ui_endpoint: endpoint.to_owned(),
        proxy_hmac_key: vec![9; 32],
        expires_at: i64::MAX,
        data_workspace_id: None,
        data_workspace_slug: None,
    };
    (service, session)
}

async fn drain_http_request_head(stream: &mut TcpStream) {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let Ok(n) = stream.read(&mut chunk).await else {
            break;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

#[tokio::test]
async fn cldb_182_active_sse_stream_survives_past_60s_through_proxy_http_or_sse() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        drain_http_request_head(&mut sock).await;
        sock.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
        )
        .await
        .unwrap();
        sock.flush().await.unwrap();
        for i in 0..13 {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let payload = format!("data: tick-{i}\n\n");
            let frame = format!("{:x}\r\n{}\r\n", payload.len(), payload);
            if sock.write_all(frame.as_bytes()).await.is_err() {
                return;
            }
            let _ = sock.flush().await;
        }
        let _ = sock.write_all(b"0\r\n\r\n").await;
        let _ = sock.flush().await;
    });

    let endpoint = format!("http://{addr}");
    let (service, session) = test_service_and_session(&endpoint);
    let req = axum::http::Request::builder()
        .method("GET")
        .uri(format!(
            "/ui-proxy/workspaces/{}/api/v1/events",
            session.workspace_id
        ))
        .body(Body::empty())
        .unwrap();
    let end = lifetime::session_end(Duration::from_secs(600), std::future::pending());
    let resp = proxy_http_or_sse(
        &endpoint,
        vec![],
        "api/v1/events",
        req,
        end,
        service,
        session,
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = tokio::time::timeout(
        Duration::from_secs(120),
        axum::body::to_bytes(resp.into_body(), 65_536),
    )
    .await
    .expect("SSE stream must complete")
    .expect("CLDB-182: active SSE stream must not abort at 60s");
    let text = String::from_utf8(body.to_vec()).unwrap();
    let ticks: Vec<&str> = text
        .lines()
        .filter(|l| l.starts_with("data: tick-"))
        .collect();
    assert_eq!(
        ticks.len(),
        13,
        "CLDB-182: proxy cut active 65s SSE stream early after {} ticks (expected 13)",
        ticks.len()
    );
    assert!(text.contains("data: tick-12"));
    upstream.abort();
}

#[tokio::test]
async fn cldb_182_mid_stream_upstream_truncation_propagates_error_instead_of_clean_eof() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        drain_http_request_head(&mut sock).await;
        sock.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 1000\r\n\r\npartial-body",
        )
        .await
        .unwrap();
        sock.flush().await.unwrap();
        drop(sock);
    });

    let endpoint = format!("http://{addr}");
    let (service, session) = test_service_and_session(&endpoint);
    let req = axum::http::Request::builder()
        .method("GET")
        .uri(format!(
            "/ui-proxy/workspaces/{}/download.txt",
            session.workspace_id
        ))
        .body(Body::empty())
        .unwrap();
    let end = lifetime::session_end(Duration::from_secs(600), std::future::pending());
    let resp = proxy_http_or_sse(
        &endpoint,
        vec![],
        "download.txt",
        req,
        end,
        service,
        session,
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body_res = tokio::time::timeout(
        Duration::from_secs(5),
        axum::body::to_bytes(resp.into_body(), 65_536),
    )
    .await
    .expect("truncated body must settle");
    assert!(
        body_res.is_err(),
        "CLDB-182: upstream mid-stream truncation must propagate a stream error, not clean EOF (got {:?})",
        body_res.map(|b| String::from_utf8_lossy(&b).into_owned())
    );
    upstream.abort();
}

#[tokio::test]
async fn cldb_182_stalled_upstream_headers_still_time_out() {
    // 1. Stalled upstream headers must fail with 502/504 within header timeout.
    let header_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let header_addr = header_listener.local_addr().unwrap();
    let header_srv = tokio::spawn(async move {
        let (mut sock, _) = header_listener.accept().await.unwrap();
        drain_http_request_head(&mut sock).await;
        futures_util::future::pending::<()>().await;
    });
    let header_ep = format!("http://{header_addr}");
    let (svc1, sess1) = test_service_and_session(&header_ep);
    let req1 = axum::http::Request::builder()
        .method("GET")
        .uri(format!("/ui-proxy/workspaces/{}/slow", sess1.workspace_id))
        .body(Body::empty())
        .unwrap();
    let end1 = lifetime::session_end(Duration::from_secs(600), std::future::pending());
    let resp1 = tokio::time::timeout(
        Duration::from_secs(75),
        proxy_http_or_sse(&header_ep, vec![], "slow", req1, end1, svc1, sess1),
    )
    .await
    .expect("CLDB-182: stalled upstream headers must time out");
    assert!(
        matches!(
            resp1.status(),
            StatusCode::BAD_GATEWAY | StatusCode::GATEWAY_TIMEOUT
        ),
        "stalled headers must return 502 or 504, got {}",
        resp1.status()
    );
    header_srv.abort();
}

#[tokio::test]
async fn cldb_182_idle_upstream_body_still_times_out() {
    // 2. Upstream that sends headers + one chunk then stalls forever must fail with stream error.
    let idle_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let idle_addr = idle_listener.local_addr().unwrap();
    let idle_srv = tokio::spawn(async move {
        let (mut sock, _) = idle_listener.accept().await.unwrap();
        drain_http_request_head(&mut sock).await;
        sock.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n10\r\ndata: first-one\n\r\n",
        )
        .await
        .unwrap();
        sock.flush().await.unwrap();
        futures_util::future::pending::<()>().await;
    });
    let idle_ep = format!("http://{idle_addr}");
    let (svc2, sess2) = test_service_and_session(&idle_ep);
    let req2 = axum::http::Request::builder()
        .method("GET")
        .uri(format!("/ui-proxy/workspaces/{}/idle", sess2.workspace_id))
        .body(Body::empty())
        .unwrap();
    let end2 = lifetime::session_end(Duration::from_secs(600), std::future::pending());
    let resp2 = proxy_http_or_sse(&idle_ep, vec![], "idle", req2, end2, svc2, sess2).await;
    assert_eq!(resp2.status(), StatusCode::OK);
    let idle_res = tokio::time::timeout(
        Duration::from_secs(75),
        axum::body::to_bytes(resp2.into_body(), 65_536),
    )
    .await
    .expect("CLDB-182: idle upstream body must time out instead of hanging forever");
    assert!(
        idle_res.is_err(),
        "CLDB-182: idle upstream body timeout must propagate an error, not clean EOF"
    );
    idle_srv.abort();
}
