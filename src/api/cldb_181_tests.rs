use super::*;
use tower::ServiceExt;

#[tokio::test]
async fn cldb_181_dashboard_exec_and_long_ps_ops_exceed_unary_timeout_without_fake_503() {
    let session_id = uuid::Uuid::new_v4();
    let stub = Router::new()
        .route(
            "/api/v1/human/persistent-sessions",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(350)).await;
                Json(json!([]))
            })
            .post(move || async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                (
                    StatusCode::CREATED,
                    Json(json!({ "session_id": session_id })),
                )
            }),
        )
        .route(
            "/api/v1/human/persistent-sessions/{id}/exec",
            post(move || async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                Json(json!({
                    "session_id": session_id,
                    "exec_seq": 1,
                    "exit_code": 0,
                    "stdout": "cargo test ok\n",
                    "stderr": "",
                    "stdout_truncated": false,
                    "stderr_truncated": false,
                    "duration_ms": 350
                }))
            }),
        )
        .route(
            "/api/v1/human/persistent-sessions/{id}/checkpoint",
            post(move || async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                Json(json!({
                    "version": 1,
                    "checkpoint_id": uuid::Uuid::new_v4(),
                    "session_id": session_id
                }))
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, stub).await;
    });

    let front = tempfile::tempdir().unwrap();
    std::fs::write(front.path().join("index.html"), "<title>test</title>").unwrap();
    let router = dashboard_router_with_bounds(
        &format!("http://{addr}"),
        None,
        front.path().to_path_buf(),
        None,
        true,
        crate::build_identity::DeploymentMode::LocalCompose,
        true,
        DashboardProxyBounds {
            unary_timeout: Duration::from_millis(150),
            stream_header_timeout: Duration::from_millis(150),
            stream_idle_timeout: Duration::from_millis(250),
            stream_max_lifetime: Duration::from_secs(2),
            streams: Arc::new(tokio::sync::Semaphore::new(4)),
        },
    )
    .unwrap();

    // 1. POST .../exec exceeding the short unary_timeout (150ms) must NOT be cut with 503.
    let exec_req = axum::http::Request::builder()
        .method("POST")
        .uri(format!(
            "/api/v1/human/persistent-sessions/{session_id}/exec"
        ))
        .header(header::AUTHORIZATION, "Bearer human-test-token")
        .header("x-aiguard-context", "ctx-a")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            r#"{"argv":["cargo","test"],"workdir":"/workspace","timeout_secs":60}"#,
        ))
        .unwrap();
    let exec_resp = tokio::time::timeout(Duration::from_secs(3), router.clone().oneshot(exec_req))
        .await
        .expect("exec request must settle")
        .unwrap();
    assert_eq!(
        exec_resp.status(),
        StatusCode::OK,
        "CLDB-181: persistent session exec must not fail at unary_timeout with 503 identity_unavailable"
    );
    let exec_bytes = axum::body::to_bytes(exec_resp.into_body(), 16384)
        .await
        .unwrap();
    let exec_json: Value = serde_json::from_slice(&exec_bytes).unwrap();
    assert_eq!(exec_json["stdout"], "cargo test ok\n");
    assert_eq!(exec_json["exit_code"], 0);

    // 2. POST create and POST checkpoint also exceed 150ms unary_timeout cleanly.
    let create_req = axum::http::Request::builder()
        .method("POST")
        .uri("/api/v1/human/persistent-sessions")
        .header(header::AUTHORIZATION, "Bearer human-test-token")
        .header("x-aiguard-context", "ctx-a")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"image_ref":"unleash:local"}"#))
        .unwrap();
    let create_resp =
        tokio::time::timeout(Duration::from_secs(3), router.clone().oneshot(create_req))
            .await
            .expect("create request must settle")
            .unwrap();
    assert_eq!(
        create_resp.status(),
        StatusCode::CREATED,
        "CLDB-181: persistent session create must not be cut at unary_timeout"
    );

    let cp_req = axum::http::Request::builder()
        .method("POST")
        .uri(format!(
            "/api/v1/human/persistent-sessions/{session_id}/checkpoint"
        ))
        .header(header::AUTHORIZATION, "Bearer human-test-token")
        .header("x-aiguard-context", "ctx-a")
        .body(Body::empty())
        .unwrap();
    let cp_resp = tokio::time::timeout(Duration::from_secs(3), router.clone().oneshot(cp_req))
        .await
        .expect("checkpoint request must settle")
        .unwrap();
    assert_eq!(
        cp_resp.status(),
        StatusCode::OK,
        "CLDB-181: persistent session checkpoint must not be cut at unary_timeout"
    );

    // 3. Negative control: ordinary GET read still enforces unary_timeout (150ms -> 503).
    let list_req = axum::http::Request::builder()
        .method("GET")
        .uri("/api/v1/human/persistent-sessions")
        .header(header::AUTHORIZATION, "Bearer human-test-token")
        .header("x-aiguard-context", "ctx-a")
        .body(Body::empty())
        .unwrap();
    let list_resp = tokio::time::timeout(Duration::from_secs(3), router.clone().oneshot(list_req))
        .await
        .expect("slow list must time out")
        .unwrap();
    assert_eq!(
        list_resp.status(),
        StatusCode::SERVICE_UNAVAILABLE,
        "ordinary unary GET must keep unary_timeout enforcement"
    );

    server.abort();
}

#[tokio::test]
async fn cldb_181_dashboard_exec_timeout_returns_504_result_unknown_without_retry() {
    let session_id = uuid::Uuid::new_v4();
    let stub = Router::new().route(
        "/api/v1/human/persistent-sessions/{id}/exec",
        post(|| async { futures_util::future::pending::<Response>().await }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, stub).await;
    });

    let front = tempfile::tempdir().unwrap();
    std::fs::write(front.path().join("index.html"), "<title>test</title>").unwrap();
    let router = dashboard_router_with_bounds(
        &format!("http://{addr}"),
        None,
        front.path().to_path_buf(),
        None,
        true,
        crate::build_identity::DeploymentMode::LocalCompose,
        true,
        DashboardProxyBounds {
            unary_timeout: Duration::from_millis(20),
            stream_header_timeout: Duration::from_millis(20),
            stream_idle_timeout: Duration::from_millis(50),
            stream_max_lifetime: Duration::from_secs(2),
            streams: Arc::new(tokio::sync::Semaphore::new(4)),
        },
    )
    .unwrap();

    let started = std::time::Instant::now();
    let req = axum::http::Request::builder()
        .method("POST")
        .uri(format!(
            "/api/v1/human/persistent-sessions/{session_id}/exec"
        ))
        .header(header::AUTHORIZATION, "Bearer human-test-token")
        .header("x-aiguard-context", "ctx-a")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            r#"{"argv":["cargo","test"],"workdir":"/workspace","timeout_secs":600}"#,
        ))
        .unwrap();
    let resp = tokio::time::timeout(Duration::from_secs(5), router.oneshot(req))
        .await
        .expect("exec timeout must eventually settle")
        .unwrap();
    let elapsed = started.elapsed();

    assert!(
        elapsed >= Duration::from_millis(500),
        "CLDB-181: exec timeout fired too early at {elapsed:?} instead of scaled 42x unary bound"
    );
    assert_eq!(
        resp.status(),
        StatusCode::GATEWAY_TIMEOUT,
        "CLDB-181: exec timeout must return 504 GATEWAY_TIMEOUT, not 503 identity_unavailable"
    );
    let bytes = axum::body::to_bytes(resp.into_body(), 16384).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"]["code"], "result_unknown");
    assert_eq!(body["error"]["retry_action"], "none");

    server.abort();
}
