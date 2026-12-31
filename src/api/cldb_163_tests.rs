//! CLDB-163: `dashboard_proxy` in `src/api.rs` must forward `Content-Length` on unary
//! responses (while never sending a bogus `Content-Length` on `204`, `304`, `HEAD`, or
//! `Content-Encoding` responses) so `ingress::is_streaming_response` does not classify
//! every proxied unary dashboard JSON response as a streaming SSE exchange.

use super::*;
use axum::http::HeaderValue;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread")]
async fn cldb_163_dashboard_proxy_preserves_unary_content_length_and_avoids_ingress_sse_pool() {
    let viewer_tok = format!("viewer-cldb163-{}", uuid::Uuid::new_v4());
    let expected_auth = format!("Bearer {viewer_tok}");
    let stub = Router::new()
        .route(
            "/api/v1/identity",
            get({
                let expected = expected_auth.clone();
                move |headers: HeaderMap| {
                    let expected = expected.clone();
                    async move {
                        if headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            == Some(expected.as_str())
                        {
                            (
                                StatusCode::OK,
                                [(header::CONTENT_TYPE, "application/json")],
                                r#"{"role":"viewer","tenant_id":"t1"}"#,
                            )
                                .into_response()
                        } else {
                            StatusCode::UNAUTHORIZED.into_response()
                        }
                    }
                }
            }),
        )
        .route(
            "/api/v1/overview",
            get(|| async {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"events":42}"#,
                )
            }),
        )
        .route(
            "/api/v1/quota",
            get(|| async { StatusCode::NO_CONTENT.into_response() }),
        )
        .route(
            "/api/v1/usage",
            get(|| async {
                let mut r = Response::new(Body::empty());
                *r.status_mut() = StatusCode::NOT_MODIFIED;
                r.headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from_static("99"));
                r
            }),
        )
        .route(
            "/api/v1/agents",
            get(|| async {
                let mut r = Response::new(Body::from(vec![0x1f, 0x8b, 0x08, 0x00]));
                *r.status_mut() = StatusCode::OK;
                r.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                r.headers_mut()
                    .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                r.headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from_static("4"));
                r
            }),
        )
        .route(
            "/api/v1/stream",
            get(|| async {
                let stream = async_stream::stream! {
                    yield Ok::<_, std::io::Error>("data: ping\n\n");
                    std::future::pending::<()>().await;
                };
                let mut r = Response::new(Body::from_stream(stream));
                r.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/event-stream"),
                );
                r
            }),
        );

    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let gw_task = tokio::spawn(async move {
        let _ = axum::serve(gw_listener, stub).await;
    });

    let front = tempfile::tempdir().unwrap();
    std::fs::write(front.path().join("index.html"), "<title>cldb163</title>").unwrap();
    let dash_router = dashboard_router_with_bounds(
        &format!("http://{gw_addr}"),
        Some(viewer_tok.clone()),
        front.path().to_path_buf(),
        None,
        false,
        crate::build_identity::DeploymentMode::LocalCompose,
        false,
        DashboardProxyBounds {
            unary_timeout: Duration::from_secs(5),
            stream_header_timeout: Duration::from_secs(5),
            stream_idle_timeout: Duration::from_secs(30),
            stream_max_lifetime: Duration::from_secs(60),
            streams: Arc::new(tokio::sync::Semaphore::new(64)),
        },
    )
    .unwrap();
    let dash_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dash_addr = dash_listener.local_addr().unwrap();
    let dash_task = tokio::spawn(async move {
        let _ = axum::serve(dash_listener, dash_router).await;
    });

    let ingress = crate::ingress::ingress_router(&format!("http://{dash_addr}")).unwrap();
    let ing_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ing_addr = ing_listener.local_addr().unwrap();
    let ing_task = tokio::spawn(async move {
        let _ = axum::serve(ing_listener, ingress).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    // 1. Direct dashboard wire check: unary JSON MUST carry Content-Length (not chunked).
    let direct = client
        .get(format!("http://{dash_addr}/api/v1/overview"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(direct.status(), reqwest::StatusCode::OK);
    assert!(
        direct.headers().get(header::TRANSFER_ENCODING).is_none()
            && direct.content_length() == Some(r#"{"events":42}"#.len() as u64),
        "CLDB-163: dashboard_proxy re-chunke une reponse JSON unaire sans Content-Length (headers={:?})",
        direct.headers()
    );
    assert_eq!(direct.text().await.unwrap(), r#"{"events":42}"#);

    // 2. Edge cases: HEAD, 204, 304, and Content-Encoding responses must NOT emit a bogus Content-Length.
    let r_head = client
        .head(format!("http://{dash_addr}/api/v1/overview"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(r_head.status(), reqwest::StatusCode::OK);
    assert!(
        r_head.headers().get(header::CONTENT_LENGTH).is_none(),
        "CLDB-163: HEAD avec Body::from_stream ne doit pas emettre de Content-Length errone"
    );

    let r204 = client
        .get(format!("http://{dash_addr}/api/v1/quota"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(r204.status(), reqwest::StatusCode::NO_CONTENT);
    assert!(
        r204.headers().get(header::CONTENT_LENGTH).is_none(),
        "CLDB-163: 204 No Content ne doit pas recevoir de Content-Length"
    );

    let r304 = client
        .get(format!("http://{dash_addr}/api/v1/usage"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(r304.status(), reqwest::StatusCode::NOT_MODIFIED);
    assert!(
        r304.headers().get(header::CONTENT_LENGTH).is_none(),
        "CLDB-163: 304 Not Modified ne doit pas recopier un Content-Length factice"
    );

    let r_enc = client
        .get(format!("http://{dash_addr}/api/v1/agents"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(r_enc.status(), reqwest::StatusCode::OK);
    assert!(
        r_enc.headers().get(header::CONTENT_LENGTH).is_none(),
        "CLDB-163: une reponse avec Content-Encoding non relaye ne doit pas recopier Content-Length"
    );

    // 3. End-to-end ingress proof: fill all 48 SSE slots (3 tenants x 16 streams via distinct bearers
    //    because dashboard strips STREAM_TENANT_HEADER on distinct mock tenants or uses caller_bearer).
    //    Use 3 distinct tenant SSE routes? Here STREAM_TENANT_HEADER is "t1", which caps at 16 per key.
    //    Even simpler: hit the per-tenant 16-stream SSE fairness cap (16 open SSE streams for t1),
    //    confirm a 17th SSE stream is rejected 429, and confirm a unary GET /api/v1/overview
    //    with the SAME tenant/bearer STILL succeeds 200 instead of hitting 429!
    let mut held_streams = Vec::new();
    for _ in 0..16 {
        let s = client
            .get(format!("http://{ing_addr}/api/v1/stream"))
            .bearer_auth(&viewer_tok)
            .send()
            .await
            .unwrap();
        assert_eq!(s.status(), reqwest::StatusCode::OK);
        held_streams.push(s);
    }
    let extra_sse = client
        .get(format!("http://{ing_addr}/api/v1/stream"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(
        extra_sse.status(),
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        "witness: 17th SSE stream for same tenant hits ingress stream cap"
    );

    // Unary JSON through ingress while all 16 stream slots for this tenant are busy MUST return 200!
    let unary = client
        .get(format!("http://{ing_addr}/api/v1/overview"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(
        unary.status(),
        reqwest::StatusCode::OK,
        "CLDB-163: une reponse unaire dashboard proxifiee consomme le pool SSE d'ingress et recoit 429"
    );
    assert_eq!(unary.text().await.unwrap(), r#"{"events":42}"#);

    drop(held_streams);
    ing_task.abort();
    dash_task.abort();
    gw_task.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn cldb_163_sse_never_forwards_content_length_and_unary_404_avoids_sse_pool() {
    let viewer_tok = format!("viewer-cldb163-edge-{}", uuid::Uuid::new_v4());
    let expected_auth = format!("Bearer {viewer_tok}");
    let stub = Router::new()
        .route(
            "/api/v1/identity",
            get({
                let expected = expected_auth.clone();
                move |headers: HeaderMap| {
                    let expected = expected.clone();
                    async move {
                        if headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            == Some(expected.as_str())
                        {
                            (
                                StatusCode::OK,
                                [(header::CONTENT_TYPE, "application/json")],
                                r#"{"role":"viewer","tenant_id":"t1"}"#,
                            )
                                .into_response()
                        } else {
                            StatusCode::UNAUTHORIZED.into_response()
                        }
                    }
                }
            }),
        )
        .route(
            "/api/v1/overview",
            get(|| async {
                (
                    StatusCode::NOT_FOUND,
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"error":"not_found"}"#,
                )
            }),
        )
        .route(
            "/api/v1/stream",
            get(|| async {
                let mut r = Response::new(Body::from("data: one\n\n"));
                r.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/event-stream"),
                );
                r.headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from_static("11"));
                r
            }),
        )
        .route(
            "/api/v1/export",
            get(|| async {
                let stream = async_stream::stream! {
                    yield Ok::<_, std::io::Error>("data: hold\n\n");
                    std::future::pending::<()>().await;
                };
                let mut r = Response::new(Body::from_stream(stream));
                r.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/event-stream"),
                );
                r
            }),
        );

    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let gw_task = tokio::spawn(async move {
        let _ = axum::serve(gw_listener, stub).await;
    });

    let front = tempfile::tempdir().unwrap();
    std::fs::write(
        front.path().join("index.html"),
        "<title>cldb163-edge</title>",
    )
    .unwrap();
    let dash_router = dashboard_router_with_bounds(
        &format!("http://{gw_addr}"),
        Some(viewer_tok.clone()),
        front.path().to_path_buf(),
        None,
        false,
        crate::build_identity::DeploymentMode::LocalCompose,
        false,
        DashboardProxyBounds {
            unary_timeout: Duration::from_secs(5),
            stream_header_timeout: Duration::from_secs(5),
            stream_idle_timeout: Duration::from_secs(30),
            stream_max_lifetime: Duration::from_secs(60),
            streams: Arc::new(tokio::sync::Semaphore::new(64)),
        },
    )
    .unwrap();
    let dash_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dash_addr = dash_listener.local_addr().unwrap();
    let dash_task = tokio::spawn(async move {
        let _ = axum::serve(dash_listener, dash_router).await;
    });

    let ingress = crate::ingress::ingress_router(&format!("http://{dash_addr}")).unwrap();
    let ing_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ing_addr = ing_listener.local_addr().unwrap();
    let ing_task = tokio::spawn(async move {
        let _ = axum::serve(ing_listener, ingress).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();

    let sse_cl = client
        .get(format!("http://{dash_addr}/api/v1/stream"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_cl.status(), reqwest::StatusCode::OK);
    assert!(
        sse_cl.headers().get(header::CONTENT_LENGTH).is_none(),
        "CLDB-163: une reponse SSE ne doit pas recopier Content-Length ({:?})",
        sse_cl.headers()
    );

    let mut held = Vec::new();
    for _ in 0..16 {
        let s = client
            .get(format!("http://{ing_addr}/api/v1/export"))
            .bearer_auth(&viewer_tok)
            .send()
            .await
            .unwrap();
        assert_eq!(s.status(), reqwest::StatusCode::OK);
        held.push(s);
    }
    let err404 = client
        .get(format!("http://{ing_addr}/api/v1/overview"))
        .bearer_auth(&viewer_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(err404.status(), reqwest::StatusCode::NOT_FOUND);
    let cl = err404
        .content_length()
        .expect("unary 404 keeps explicit Content-Length");
    let body_bytes = err404.bytes().await.unwrap();
    assert_eq!(cl, body_bytes.len() as u64);
    let err_json: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(err_json["error"], "not_found");
    assert_eq!(err_json["status"], 404);

    drop(held);
    ing_task.abort();
    dash_task.abort();
    gw_task.abort();
}
