//! Uniform operational endpoints (`GET /readyz`, `GET /version`) shared across
//! `ai-guard` HTTP roles (`gateway`, `gateway-interconnect`, `dashboard`, `model-ingress`).
//!
//! - `GET /version`: `OVPT-VERSION-1` runtime version (`ProductVersionV1::current()`,
//!   honoring `OVPT_RELEASE_TAG` with `Cache-Control: no-store`).
//! - `GET /readyz`: real dependency readiness probe returning `200 OK` JSON when ready,
//!   or canonical RFC 7807 `503 Service Unavailable` (`application/problem+json` with
//!   correlated `request_id`) when any critical dependency is unavailable.

use crate::{
    build_identity::ProductVersionV1,
    observability::{
        RequestCorrelation, ResponseLogMeta, SERVICE_GATEWAY, correlation_from_request,
    },
    problem_details::problem_response,
};
use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::time::Duration;

const UPSTREAM_READYZ_TIMEOUT: Duration = Duration::from_secs(2);

/// Canonical `GET /version` handler (`OVPT-VERSION-1`, `Cache-Control: no-store`).
pub async fn version_endpoint() -> (
    StatusCode,
    [(header::HeaderName, HeaderValue); 1],
    Json<ProductVersionV1>,
) {
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(ProductVersionV1::current()),
    )
}

/// Canonical `200 OK` readiness payload (`Cache-Control: no-store`).
pub fn ready_ok_response(service: &'static str) -> Response {
    let version = ProductVersionV1::current().version;
    let mut response = (
        StatusCode::OK,
        Json(json!({
            "status": "ready",
            "service": service,
            "version": version,
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.extensions_mut().insert(ResponseLogMeta {
        actor_type: Some("system"),
        ..ResponseLogMeta::default()
    });
    response
}

/// Canonical `503 Service Unavailable` RFC 7807 readiness failure payload.
pub fn ready_unavailable_response(code: &str, detail: &str, request_id: &str) -> Response {
    let mut response = problem_response(
        StatusCode::SERVICE_UNAVAILABLE,
        code,
        detail,
        "/readyz",
        request_id,
    );
    if let Some(meta) = response.extensions_mut().get_mut::<ResponseLogMeta>() {
        meta.actor_type = Some("system");
    }
    response
}

/// Gateway `GET /readyz`: verifies credentials, every tenant store, owned human authority
/// (when active), and Mode 2 AIFM companion store (when enabled).
pub async fn gateway_readyz(
    State(state): State<crate::api::GatewayState>,
    request: Request,
) -> Response {
    let corr = correlation_from_request(&request);
    if state.is_ready() {
        ready_ok_response(SERVICE_GATEWAY)
    } else {
        ready_unavailable_response(
            "SERVICE_NOT_READY",
            "Gateway dependencies are not ready.",
            &corr.request_id,
        )
    }
}

/// Bounded upstream readiness probe shared by `dashboard` (upstream `/readyz`)
/// and `model-ingress` (upstream `/health`), propagating `X-Request-ID` + `traceparent`.
pub async fn probe_upstream_readyz(
    client: &reqwest::Client,
    upstream_origin: &reqwest::Url,
    upstream_path: &str,
    service: &'static str,
    code: &str,
    detail: &str,
    corr: &RequestCorrelation,
) -> Response {
    let mut url = upstream_origin.clone();
    url.set_path(upstream_path);
    url.set_query(None);
    url.set_fragment(None);
    let req = corr.apply_to_reqwest(
        client
            .get(url)
            .header(header::ACCEPT, "application/json")
            .timeout(UPSTREAM_READYZ_TIMEOUT),
    );
    let ready = tokio::time::timeout(UPSTREAM_READYZ_TIMEOUT, req.send())
        .await
        .ok()
        .and_then(Result::ok)
        .is_some_and(|resp| resp.status().is_success());
    if ready {
        ready_ok_response(service)
    } else {
        ready_unavailable_response(code, detail, &corr.request_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        observability::{HEADER_REQUEST_ID, SERVICE_DASHBOARD},
        problem_details::PROBLEM_JSON_CONTENT_TYPE,
    };
    use axum::{Router, routing::get};

    #[tokio::test]
    async fn version_and_ready_responses_follow_canonical_contract() {
        let (status, headers, Json(ver)) = version_endpoint().await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[0].1, "no-store");
        assert_eq!(ver.product, "ai-guard");
        assert!(!ver.version.is_empty());

        let ok = ready_ok_response(SERVICE_GATEWAY);
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.headers()[header::CACHE_CONTROL], "no-store");

        let down = ready_unavailable_response("SERVICE_NOT_READY", "Store down.", "req-ready-1");
        assert_eq!(down.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            down.headers()[header::CONTENT_TYPE],
            PROBLEM_JSON_CONTENT_TYPE
        );
        let body: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(down.into_body(), 4096).await.unwrap())
                .unwrap();
        assert_eq!(body["code"], "SERVICE_NOT_READY");
        assert_eq!(body["request_id"], "req-ready-1");
        assert_eq!(body["status"], 503);
    }

    #[tokio::test]
    async fn probe_upstream_readyz_handles_200_and_503_and_propagates_request_id() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
        let seen_clone = std::sync::Arc::clone(&seen);
        let app = Router::new()
            .route(
                "/readyz",
                get(move |req: Request| {
                    let seen_clone = std::sync::Arc::clone(&seen_clone);
                    async move {
                        if let Some(id) = req
                            .headers()
                            .get(HEADER_REQUEST_ID)
                            .and_then(|v| v.to_str().ok())
                        {
                            *seen_clone.lock().unwrap() = Some(id.to_owned());
                        }
                        StatusCode::OK
                    }
                }),
            )
            .route("/down", get(|| async { StatusCode::SERVICE_UNAVAILABLE }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let origin = reqwest::Url::parse(&format!("http://{addr}/")).unwrap();
        let mut corr = RequestCorrelation::fresh();
        corr.request_id = "probe-corr-123".to_owned();

        let ok = probe_upstream_readyz(
            &client,
            &origin,
            "/readyz",
            SERVICE_DASHBOARD,
            "UPSTREAM_NOT_READY",
            "Down.",
            &corr,
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(seen.lock().unwrap().as_deref(), Some("probe-corr-123"));

        let fail = probe_upstream_readyz(
            &client,
            &origin,
            "/down",
            SERVICE_DASHBOARD,
            "UPSTREAM_NOT_READY",
            "Down.",
            &corr,
        )
        .await;
        assert_eq!(fail.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            fail.headers()[header::CONTENT_TYPE],
            PROBLEM_JSON_CONTENT_TYPE
        );
        task.abort();
    }
}
