//! Canonical RFC 7807 (`application/problem+json`) hybrid error normalization and
//! zero-dependency anti-crash panic safety net for all `ai-guard` HTTP roles.
//!
//! Zero-regression boundaries strictly enforced:
//! - GuardPort `/v1/*` (`Unleash` `#[serde(deny_unknown_fields)]`) -> closed JSON preserved.
//! - Mode 2 AIFM `/api/v1/installations/*` (`ovpt-aifm` `#[serde(deny_unknown_fields)]`) -> closed JSON preserved.
//! - Worker supervision & admission `/api/v1/workers/*` (`AdmissionResultV1` `#[serde(deny_unknown_fields)]`,
//!   `supervision_inactive` typed code) -> closed JSON preserved.
//! - Worker relay `/api/v1/relay/*` (`RelaySendRefusalV1` closed `Envelope<T>`) -> closed JSON preserved.
//! - Opaque disabled-namespace `404`s (`OpaqueEmptyNotFound`) -> empty body preserved.
//! - `/healthz` `503` -> exact legacy JSON payload preserved (`http_tests.rs`).
//! - Public/Human/OIDC/Dashboard/Ingress/Model-Ingress errors -> RFC 7807 `application/problem+json`
//!   carrying `type`, `title`, `status`, `code`, `detail`, `instance`, `request_id` PLUS preserved
//!   backward-compatible `"error"` extension member.

use crate::observability::{
    ResponseLogMeta, correlation_from_request, log_service_event_stderr, record_current_error_code,
    sanitize_http_path, sanitize_log_text,
};
use axum::{
    body::Body,
    extract::Request,
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::Response,
};
use futures_util::FutureExt;
use serde_json::{Map, Value, json};
use std::{any::Any, panic::AssertUnwindSafe};

pub const PROBLEM_JSON_CONTENT_TYPE: &str = "application/problem+json";
const MAX_PROBLEM_BODY_BYTES: usize = 64 * 1024;
const FALLBACK_PROBLEM_BYTES: &[u8] = br#"{"type":"about:blank","title":"Internal Server Error","status":500,"code":"INTERNAL_ERROR","detail":"An unexpected internal error occurred."}"#;

/// Marker extension placed on disabled machine-namespace opaque `404` responses so the
/// RFC 7807 middleware preserves their intentional empty body and security headers verbatim.
#[derive(Clone, Copy, Debug)]
pub struct OpaqueEmptyNotFound;

/// Marker extension placed on closed wire-protocol responses (e.g. GuardPort custom prefixes)
/// that must retain their exact schema without top-level RFC 7807 additions.
#[derive(Clone, Copy, Debug)]
pub struct SkipProblemDetails;

/// Marks a `Response` as an intentional opaque empty `404`.
pub fn mark_opaque_empty_not_found(mut response: Response) -> Response {
    response.extensions_mut().insert(OpaqueEmptyNotFound);
    response
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProblemDetailsPolicy {
    /// Gateway, Dashboard, Ingress, HTTP Relay: exempts closed machine protocols
    /// (`/v1/*` GuardPort, `/api/v1/installations/*` AIFM) and `/healthz`.
    Standard,
    /// Model Ingress: serves `/v1/chat/completions` directly (not GuardPort), so only `/healthz`
    /// is exempt from RFC 7807 body normalization.
    ModelIngress,
}

fn within_namespace(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

pub fn is_problem_details_exempt_path(path: &str, policy: ProblemDetailsPolicy) -> bool {
    if path == "/healthz" {
        return true;
    }
    let canonical = path
        .strip_prefix("/control")
        .filter(|tail| tail.is_empty() || tail.starts_with('/'))
        .unwrap_or(path);
    match policy {
        ProblemDetailsPolicy::Standard => {
            within_namespace(canonical, "/v1")
                || within_namespace(canonical, "/api/v1/installations")
                || within_namespace(canonical, "/api/v1/workers")
                || within_namespace(canonical, "/api/workers")
                || within_namespace(canonical, "/api/v1/relay")
        }
        ProblemDetailsPolicy::ModelIngress => false,
    }
}

pub fn canonical_title(status: StatusCode) -> &'static str {
    status
        .canonical_reason()
        .unwrap_or(if status.is_server_error() {
            "Internal Server Error"
        } else {
            "Client Error"
        })
}

pub fn default_problem_code(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "BAD_REQUEST",
        401 => "UNAUTHORIZED",
        403 => "FORBIDDEN",
        404 => "NOT_FOUND",
        405 => "METHOD_NOT_ALLOWED",
        408 => "REQUEST_TIMEOUT",
        409 => "CONFLICT",
        413 => "PAYLOAD_TOO_LARGE",
        414 => "URI_TOO_LONG",
        415 => "UNSUPPORTED_MEDIA_TYPE",
        422 => "UNPROCESSABLE_ENTITY",
        428 => "PRECONDITION_REQUIRED",
        429 => "TOO_MANY_REQUESTS",
        431 => "REQUEST_HEADER_FIELDS_TOO_LARGE",
        500 => "INTERNAL_ERROR",
        501 => "NOT_IMPLEMENTED",
        502 => "BAD_GATEWAY",
        503 => "SERVICE_UNAVAILABLE",
        504 => "GATEWAY_TIMEOUT",
        code if code >= 500 => "SERVER_ERROR",
        _ => "CLIENT_ERROR",
    }
}

pub fn default_problem_detail(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "The request is invalid or malformed.",
        401 => "Authentication is required or invalid.",
        403 => "Access to this resource is forbidden.",
        404 => "The requested resource was not found.",
        405 => "The HTTP method is not allowed for this resource.",
        408 => "The request timed out.",
        409 => "The request conflicts with the current resource state.",
        413 => "The request payload exceeds the maximum allowed size.",
        414 => "The request URI exceeds the maximum allowed length.",
        415 => "The request Content-Type is not supported.",
        422 => "The request payload could not be processed.",
        428 => "A required precondition was not met.",
        429 => "Too many requests. Please retry later.",
        431 => "The request headers exceed the maximum allowed size.",
        500 => "An unexpected internal error occurred.",
        501 => "This capability is not implemented.",
        502 => "An upstream service returned an invalid response or is unreachable.",
        503 => "The service is temporarily unavailable.",
        504 => "The upstream service timed out.",
        code if code >= 500 => "An internal server error occurred.",
        _ => "The request could not be completed.",
    }
}

fn is_slug_code(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 96
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn to_upper_snake_code(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }
    out.trim_matches('_').to_owned()
}

fn looks_like_internal_leak(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    [
        "failed to deserialize",
        "sqlx",
        "rusqlite",
        "sqlite",
        "mysql_async",
        "tokio_postgres",
        "panicked at",
        "stack backtrace",
        "/volumes/",
        "/app/",
        "/var/",
        "src/",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn sanitize_problem_detail(raw: Option<&str>, status: StatusCode) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) if !looks_like_internal_leak(text) => {
            let clean = sanitize_log_text(text);
            if clean.is_empty() {
                default_problem_detail(status).to_owned()
            } else {
                clean
            }
        }
        _ => default_problem_detail(status).to_owned(),
    }
}

/// Build a canonical RFC 7807 `application/problem+json` response.
pub fn problem_response(
    status: StatusCode,
    code: &str,
    detail: &str,
    instance: &str,
    request_id: &str,
) -> Response {
    let upper_code = if code.is_empty() {
        default_problem_code(status).to_owned()
    } else {
        to_upper_snake_code(code)
    };
    let safe_instance = sanitize_http_path(instance);
    let safe_detail = sanitize_problem_detail(Some(detail), status);
    let payload = json!({
        "type": "about:blank",
        "title": canonical_title(status),
        "status": status.as_u16(),
        "code": upper_code,
        "detail": safe_detail,
        "instance": safe_instance,
        "request_id": request_id,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| FALLBACK_PROBLEM_BYTES.to_vec());
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(PROBLEM_JSON_CONTENT_TYPE),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response.extensions_mut().insert(ResponseLogMeta {
        error_code: Some(upper_code),
        ..ResponseLogMeta::default()
    });
    response
}

fn extract_panic_summary(payload: &(dyn Any + Send)) -> String {
    let raw = if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "non-string panic payload".to_owned()
    };
    sanitize_log_text(&raw)
}

fn build_panic_response(
    service: &'static str,
    method: &Method,
    path: &str,
    corr: &crate::observability::RequestCorrelation,
    payload: &(dyn Any + Send),
) -> Response {
    let summary = extract_panic_summary(payload);
    log_service_event_stderr(
        service,
        "error",
        "http.panic",
        &[
            ("event", json!("http.panic")),
            ("request_id", json!(corr.request_id)),
            ("trace_id", json!(corr.trace_id)),
            ("span_id", json!(corr.span_id)),
            ("method", json!(method.as_str())),
            ("http_method", json!(method.as_str())),
            ("path", json!(path)),
            ("http_path", json!(path)),
            ("status", json!(500)),
            ("http_status", json!(500)),
            ("error_code", json!("INTERNAL_ERROR")),
            ("panic", json!(summary)),
        ],
    );
    record_current_error_code("INTERNAL_ERROR");
    let body_json = json!({
        "type": "about:blank",
        "title": "Internal Server Error",
        "status": 500,
        "code": "INTERNAL_ERROR",
        "detail": "An unexpected internal error occurred.",
        "instance": path,
        "request_id": corr.request_id,
        "error": {
            "code": "internal_error",
            "message": "An unexpected internal error occurred.",
            "retry_action": "retry"
        }
    });
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        let bytes =
            serde_json::to_vec(&body_json).unwrap_or_else(|_| FALLBACK_PROBLEM_BYTES.to_vec());
        Body::from(bytes)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(PROBLEM_JSON_CONTENT_TYPE),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    corr.apply_to_response(&mut response);
    response.extensions_mut().insert(ResponseLogMeta {
        error_code: Some("INTERNAL_ERROR".to_owned()),
        ..ResponseLogMeta::default()
    });
    response
}

fn enrich_existing_json_object(
    mut obj: Map<String, Value>,
    status: StatusCode,
    path: &str,
    request_id: &str,
) -> (Value, String) {
    let raw_code = obj
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .or_else(|| obj.get("code").and_then(Value::as_str))
        .or_else(|| {
            obj.get("error")
                .and_then(Value::as_str)
                .filter(|s| is_slug_code(s))
        });
    let upper_code = raw_code
        .map(to_upper_snake_code)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_problem_code(status).to_owned());

    let raw_detail = obj
        .get("detail")
        .and_then(Value::as_str)
        .or_else(|| {
            obj.get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
        })
        .or_else(|| obj.get("message").and_then(Value::as_str))
        .or_else(|| {
            obj.get("error")
                .and_then(Value::as_str)
                .filter(|s| !is_slug_code(s))
        });
    let detail = sanitize_problem_detail(raw_detail, status);

    obj.entry("type".to_owned())
        .or_insert_with(|| Value::String("about:blank".to_owned()));
    obj.insert(
        "title".to_owned(),
        Value::String(canonical_title(status).to_owned()),
    );
    obj.insert("status".to_owned(), json!(status.as_u16()));
    obj.insert("code".to_owned(), Value::String(upper_code.clone()));
    obj.insert("detail".to_owned(), Value::String(detail));
    obj.insert("instance".to_owned(), Value::String(path.to_owned()));
    obj.insert(
        "request_id".to_owned(),
        Value::String(request_id.to_owned()),
    );
    (Value::Object(obj), upper_code)
}

fn fresh_problem_json(status: StatusCode, path: &str, request_id: &str) -> (Value, String) {
    let code = default_problem_code(status).to_owned();
    let payload = json!({
        "type": "about:blank",
        "title": canonical_title(status),
        "status": status.as_u16(),
        "code": code,
        "detail": default_problem_detail(status),
        "instance": path,
        "request_id": request_id,
    });
    (payload, code)
}

fn is_json_content_type(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .is_some_and(|media| {
            media.eq_ignore_ascii_case("application/json")
                || media.eq_ignore_ascii_case(PROBLEM_JSON_CONTENT_TYPE)
        })
}

/// Axum middleware providing:
/// 1. Zero-dependency handler panic catching (`AssertUnwindSafe(...).catch_unwind()`), returning
///    RFC 7807 `500` instead of crashing the connection task and terminating the Gateway.
/// 2. Hybrid RFC 7807 (`application/problem+json`) normalization for all non-exempt `4xx`/`5xx`
///    responses (preserving nested `"error"` and extension fields while scrubbing bare Axum
///    `text/plain` rejections and populating empty `404`/`405` responses).
pub async fn rfc7807_and_panic_middleware(
    service: &'static str,
    policy: ProblemDetailsPolicy,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let path = sanitize_http_path(request.uri().path());
    let corr = correlation_from_request(&request);

    let response = match AssertUnwindSafe(next.run(request)).catch_unwind().await {
        Ok(resp) => resp,
        Err(payload) => {
            return build_panic_response(service, &method, &path, &corr, payload.as_ref());
        }
    };

    let status = response.status();
    if !status.is_client_error() && !status.is_server_error() {
        return response;
    }
    if response.extensions().get::<OpaqueEmptyNotFound>().is_some()
        || response.extensions().get::<SkipProblemDetails>().is_some()
        || is_problem_details_exempt_path(&path, policy)
    {
        return response;
    }

    let (mut parts, body) = response.into_parts();
    let json_ct = is_json_content_type(&parts.headers);
    let bytes = axum::body::to_bytes(body, MAX_PROBLEM_BODY_BYTES)
        .await
        .ok();
    let (problem_value, error_code) = match bytes {
        Some(ref raw) if json_ct && !raw.is_empty() => match serde_json::from_slice::<Value>(raw) {
            Ok(Value::Object(obj)) => {
                enrich_existing_json_object(obj, status, &path, &corr.request_id)
            }
            _ => fresh_problem_json(status, &path, &corr.request_id),
        },
        _ => fresh_problem_json(status, &path, &corr.request_id),
    };

    record_current_error_code(&error_code);
    if let Some(meta) = parts.extensions.get_mut::<ResponseLogMeta>() {
        if meta.error_code.is_none() {
            meta.error_code = Some(error_code);
        }
    } else {
        parts.extensions.insert(ResponseLogMeta {
            error_code: Some(error_code),
            ..ResponseLogMeta::default()
        });
    }

    parts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(PROBLEM_JSON_CONTENT_TYPE),
    );
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::TRANSFER_ENCODING);
    if !parts.headers.contains_key(header::CACHE_CONTROL) {
        parts
            .headers
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }

    let out_body = if method == Method::HEAD {
        Body::empty()
    } else {
        let encoded =
            serde_json::to_vec(&problem_value).unwrap_or_else(|_| FALLBACK_PROBLEM_BYTES.to_vec());
        Body::from(encoded)
    };
    Response::from_parts(parts, out_body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::observability::{HEADER_REQUEST_ID, SERVICE_GATEWAY, http_observability_middleware};
    use axum::{Router, middleware, response::IntoResponse, routing::get};
    use tower::ServiceExt;

    async fn panic_str() -> Response {
        panic!("secret Bearer hidden_panic_tok /app/private.sqlite")
    }

    async fn panic_owned() -> Response {
        panic!("{}", String::from("owned panic text"))
    }

    async fn panic_non_str() -> Response {
        std::panic::panic_any(42_u32)
    }

    fn problem_test_router() -> Router {
        Router::new()
            .route("/panic-str", get(panic_str))
            .route("/panic-owned", get(panic_owned))
            .route("/panic-non-str", get(panic_non_str))
            .route(
                "/text-err",
                get(|| async {
                    (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "Failed to deserialize the JSON body into the target type: SecretStruct",
                    )
                }),
            )
            .route(
                "/opaque-404",
                get(|| async { mark_opaque_empty_not_found(StatusCode::NOT_FOUND.into_response()) }),
            )
            .route(
                "/v1/guard-err",
                get(|| async {
                    (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({"schema_version":"unleash.guard.v1","error":{"code":"INVALID_REQUEST"}})),
                    )
                }),
            )
            .route(
                "/human-err",
                get(|| async {
                    (
                        StatusCode::FORBIDDEN,
                        axum::Json(json!({"error":{"code":"permission_denied","message":"Denied.","retry_action":"authenticate"}})),
                    )
                }),
            )
            .route("/ok", get(|| async { StatusCode::OK }))
            .layer(middleware::from_fn(|req, next| {
                rfc7807_and_panic_middleware(
                    SERVICE_GATEWAY,
                    ProblemDetailsPolicy::Standard,
                    req,
                    next,
                )
            }))
            .layer(middleware::from_fn(|req, next| {
                http_observability_middleware(SERVICE_GATEWAY, req, next)
            }))
    }

    #[tokio::test]
    async fn middleware_catches_panics_and_normalizes_text_plain() {
        let app = problem_test_router();
        for path in ["/panic-str", "/panic-owned", "/panic-non-str"] {
            let resp = app
                .clone()
                .oneshot(
                    Request::get(path)
                        .header(HEADER_REQUEST_ID, "panic-req-1")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(
                resp.headers()[header::CONTENT_TYPE],
                PROBLEM_JSON_CONTENT_TYPE
            );
            assert_eq!(resp.headers()[HEADER_REQUEST_ID], "panic-req-1");
            let bytes = axum::body::to_bytes(resp.into_body(), 8192).await.unwrap();
            let raw = String::from_utf8_lossy(&bytes);
            assert!(!raw.contains("hidden_panic_tok"));
            assert!(!raw.contains("/app/private.sqlite"));
            let val: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(val["code"], "INTERNAL_ERROR");
            assert_eq!(val["request_id"], "panic-req-1");
        }

        let ok = app
            .clone()
            .oneshot(Request::get("/ok").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);

        let txt = app
            .oneshot(Request::get("/text-err").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(txt.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            txt.headers()[header::CONTENT_TYPE],
            PROBLEM_JSON_CONTENT_TYPE
        );
        let bytes = axum::body::to_bytes(txt.into_body(), 8192).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("SecretStruct"));
    }

    #[tokio::test]
    async fn middleware_preserves_exemptions_hybrid_and_head() {
        let app = problem_test_router();
        let opaque = app
            .clone()
            .oneshot(Request::get("/opaque-404").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(opaque.status(), StatusCode::NOT_FOUND);
        assert!(
            axum::body::to_bytes(opaque.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );

        let guard = app
            .clone()
            .oneshot(Request::get("/v1/guard-err").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let gval: Value =
            serde_json::from_slice(&axum::body::to_bytes(guard.into_body(), 4096).await.unwrap())
                .unwrap();
        assert!(gval.get("type").is_none());
        assert_eq!(gval["schema_version"], "unleash.guard.v1");

        let human = app
            .clone()
            .oneshot(Request::get("/human-err").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            human.headers()[header::CONTENT_TYPE],
            PROBLEM_JSON_CONTENT_TYPE
        );
        let hval: Value =
            serde_json::from_slice(&axum::body::to_bytes(human.into_body(), 4096).await.unwrap())
                .unwrap();
        assert_eq!(hval["code"], "PERMISSION_DENIED");
        assert_eq!(hval["error"]["code"], "permission_denied");
        assert_eq!(hval["error"]["retry_action"], "authenticate");

        let head_nf = app
            .oneshot(Request::head("/missing").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(head_nf.status(), StatusCode::NOT_FOUND);
        assert!(
            axum::body::to_bytes(head_nf.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn policy_and_helper_branches_cover_status_and_leak_filters() {
        assert!(is_problem_details_exempt_path(
            "/healthz",
            ProblemDetailsPolicy::ModelIngress
        ));
        assert!(!is_problem_details_exempt_path(
            "/v1/chat/completions",
            ProblemDetailsPolicy::ModelIngress
        ));
        assert!(is_problem_details_exempt_path(
            "/v1/evaluate",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/api/v1/installations/1/missions",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/api/v1/workers/reservations",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/api/workers/1/transitions",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/control/api/v1/workers/supervised-reservations",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/api/v1/relay/messages",
            ProblemDetailsPolicy::Standard
        ));
        assert!(is_problem_details_exempt_path(
            "/control/api/v1/relay/messages",
            ProblemDetailsPolicy::Standard
        ));
        assert!(looks_like_internal_leak("rusqlite: table missing"));
        assert!(!looks_like_internal_leak("Access denied."));
        let p = problem_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_not_ready",
            "Not ready",
            "/readyz?x=1",
            "req-1",
        );
        assert_eq!(p.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(p.headers()[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    }
}
