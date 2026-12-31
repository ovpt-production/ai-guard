//! Canonical OVPT structured JSON (NDJSON) logging and end-to-end request correlation
//! (`X-Request-ID` + W3C `traceparent`) for `ai-guard` (`gateway`, `dashboard`,
//! `ingress`, `http-relay`, `model-ingress`, `web-egress`, `setup-prepare`, `broker`).
//!
//! Contract: `OVPT-API-LOG-CONTRACT-v1` & `ovtp-ops/docs/logging-contract.md` (Mandat 45 / M333).
//! - Every stdout line is a single compact JSON object (`timestamp` RFC 3339 UTC `Z`,
//!   strict lowercase `level`, canonical `service`, runtime `version`, `event`, `message`).
//! - Zero secrets/PII: recursively redacts nested `Value::Object`/`Value::Array`, sensitive keys,
//!   `Authorization`, `Bearer`/`Basic`/`ApiKey`/`Token`, JWT, multi-cookie `Cookie`/`Set-Cookie`,
//!   OpenBao `hvs.`/`hvb.`/`hvr.`, `AGE-SECRET-KEY-`, `ghp_`/`glpat-`/`xoxb-`/`AKIA`/`sk-`,
//!   PEM keys, DSN `://user:pass@`, sensitive query params, and email addresses.
//! - Validates incoming `X-Request-ID` (`^[A-Za-z0-9._-]{1,128}$`, rejecting secret prefixes)
//!   and W3C `traceparent` (`^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$`); regenerates RFC 4122 UUIDv4.

use axum::{
    extract::Request,
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    middleware::Next,
    response::Response,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};
use uuid::Uuid;

pub const HEADER_REQUEST_ID: &str = "x-request-id";
pub const HEADER_TRACEPARENT: &str = "traceparent";
pub const HEADER_DATA_WORKSPACE_ID: &str = "x-aiguard-data-workspace-id";

pub const SERVICE_GATEWAY: &str = "ai-guard-gateway";
pub const SERVICE_DASHBOARD: &str = "ai-guard-dashboard";
pub const SERVICE_INGRESS: &str = "ai-guard-ingress";
pub const SERVICE_SETUP_PREPARE: &str = "setup-prepare";
pub const SERVICE_HTTP_RELAY: &str = "ai-guard-http-relay";
pub const SERVICE_MODEL_INGRESS: &str = "ai-guard-model-ingress";
pub const SERVICE_WEB_EGRESS_MEDIATOR: &str = "ai-guard-web-egress";
pub const SERVICE_BROKER: &str = "ai-guard-broker";
pub const SERVICE_BROKER_ENFORCER: &str = "ai-guard-broker-enforcer";
pub const SERVICE_BROKER_EXECUTOR: &str = "ai-guard-broker-executor";

type SharedLogBuffer = Arc<Mutex<Vec<String>>>;

/// Optional in-process sink hook used by integration tests to capture emitted NDJSON lines
/// deterministically alongside normal `stdout`/`stderr` output.
static TEST_LOG_SINK: OnceLock<Mutex<Option<SharedLogBuffer>>> = OnceLock::new();

tokio::task_local! {
    static CURRENT_CORRELATION: RequestCorrelation;
    static CURRENT_LOG_META: RequestLogMetaSlot;
}

#[derive(Clone, Default)]
pub struct RequestLogMetaSlot {
    inner: Arc<Mutex<RequestLogMetaState>>,
}

#[derive(Clone, Debug, Default)]
struct RequestLogMetaState {
    meta: ResponseLogMeta,
    matched_path: Option<String>,
}

impl RequestLogMetaSlot {
    fn snapshot(&self) -> RequestLogMetaState {
        self.inner.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

#[doc(hidden)]
pub struct LogCaptureGuard {
    lines: SharedLogBuffer,
}

impl LogCaptureGuard {
    /// Install a temporary log capture buffer for tests; restored automatically on `Drop`.
    pub fn install() -> Self {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let cell = TEST_LOG_SINK.get_or_init(|| Mutex::new(None));
        if let Ok(mut slot) = cell.lock() {
            *slot = Some(Arc::clone(&lines));
        }
        Self { lines }
    }

    pub fn snapshot(&self) -> Vec<String> {
        self.lines.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl Drop for LogCaptureGuard {
    fn drop(&mut self) {
        if let Some(cell) = TEST_LOG_SINK.get()
            && let Ok(mut slot) = cell.lock()
        {
            *slot = None;
        }
    }
}

/// Canonical UTC RFC 3339 timestamp with `Z` suffix (`2026-12-11T10:15:42.123Z`).
pub fn now_rfc3339_utc() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Runtime product version following `OVPT-VERSION-1` (`OVPT_RELEASE_TAG` -> `OVPT_BUILD_VERSION` -> `CARGO_PKG_VERSION`).
pub fn runtime_version() -> String {
    crate::build_identity::ProductVersionV1::current().version
}

fn has_secret_request_id_prefix(raw: &str) -> bool {
    const FORBIDDEN_PREFIXES: &[&str] = &[
        "sk-",
        "hvs.",
        "hvb.",
        "hvr.",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
        "eyJ",
        "AKIA",
        "AIza",
        "hf_",
        "dckr_pat_",
        "dckr_oat_",
        "AGE-SECRET-KEY-",
        "aigh1_",
        "aigw1_",
        "aigw1.",
    ];
    FORBIDDEN_PREFIXES.iter().any(|p| raw.starts_with(p))
}

/// Strictly validate `X-Request-ID` (`^[A-Za-z0-9._-]{1,128}$`, rejecting secret prefixes)
/// against log forging / CRLF and accidental credential reflection.
pub fn parse_valid_request_id(raw: &str) -> Option<&str> {
    if !(1..=128).contains(&raw.len()) {
        return None;
    }
    if has_secret_request_id_prefix(raw) {
        return None;
    }
    if raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        Some(raw)
    } else {
        None
    }
}

/// Strictly validate W3C `traceparent` (`^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$`)
/// and reject all-zero trace_id or parent_span_id per W3C Trace Context specification.
pub fn parse_valid_traceparent(raw: &str) -> Option<(String, String, String)> {
    let mut parts = raw.split('-');
    let version = parts.next()?;
    let trace_id = parts.next()?;
    let parent_span_id = parts.next()?;
    let flags = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if version != "00" || trace_id.len() != 32 || parent_span_id.len() != 16 || flags.len() != 2 {
        return None;
    }
    let is_lower_hex = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    if !is_lower_hex(trace_id) || !is_lower_hex(parent_span_id) || !is_lower_hex(flags) {
        return None;
    }
    if trace_id.bytes().all(|b| b == b'0') || parent_span_id.bytes().all(|b| b == b'0') {
        return None;
    }
    Some((
        trace_id.to_owned(),
        parent_span_id.to_owned(),
        flags.to_owned(),
    ))
}

/// Generate a canonical RFC 4122 UUIDv4 request identifier.
pub fn generate_request_id() -> String {
    Uuid::new_v4().to_string()
}

pub fn generate_trace_id() -> String {
    Uuid::new_v4().simple().to_string()
}

pub fn generate_span_id() -> String {
    let full = Uuid::new_v4().simple().to_string();
    full[..16].to_owned()
}

/// Per-request correlation context carried in `Request::extensions()` and task-local
/// `CURRENT_CORRELATION`, propagated to every downstream HTTP/WebSocket call and HTTP response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestCorrelation {
    pub request_id: String,
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub trace_flags: String,
    pub explicit_request_id: bool,
}

impl RequestCorrelation {
    pub fn fresh() -> Self {
        Self {
            request_id: generate_request_id(),
            trace_id: generate_trace_id(),
            span_id: generate_span_id(),
            parent_span_id: None,
            trace_flags: "01".to_owned(),
            explicit_request_id: false,
        }
    }

    pub fn from_headers(headers: &HeaderMap) -> Self {
        let incoming_req_id = headers
            .get(HEADER_REQUEST_ID)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .and_then(parse_valid_request_id);
        let (request_id, explicit_request_id) = match incoming_req_id {
            Some(valid) => (valid.to_owned(), true),
            None => (generate_request_id(), false),
        };
        let incoming_tp = headers
            .get(HEADER_TRACEPARENT)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .and_then(parse_valid_traceparent);
        let (trace_id, parent_span_id, trace_flags) = match incoming_tp {
            Some((tid, psid, flags)) => (tid, Some(psid), flags),
            None => (generate_trace_id(), None, "01".to_owned()),
        };
        Self {
            request_id,
            trace_id,
            span_id: generate_span_id(),
            parent_span_id,
            trace_flags,
            explicit_request_id,
        }
    }

    /// W3C `traceparent` header representing THIS hop (`00-<trace_id>-<span_id>-<flags>`).
    pub fn traceparent_value(&self) -> String {
        format!("00-{}-{}-{}", self.trace_id, self.span_id, self.trace_flags)
    }

    /// Attach validated `X-Request-ID` and `traceparent` headers onto a `reqwest::RequestBuilder`.
    pub fn apply_to_reqwest(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        builder
            .header(HEADER_REQUEST_ID, self.request_id.as_str())
            .header(HEADER_TRACEPARENT, self.traceparent_value())
    }

    /// Set (overwriting any invalid/spoofed incoming values) `X-Request-ID` and `traceparent`
    /// onto a `HeaderMap` for downstream forwarding.
    pub fn apply_to_header_map(&self, headers: &mut HeaderMap) {
        if let Ok(req_val) = HeaderValue::from_str(&self.request_id) {
            headers.insert(HeaderName::from_static(HEADER_REQUEST_ID), req_val);
        }
        if let Ok(tp_val) = HeaderValue::from_str(&self.traceparent_value()) {
            headers.insert(HeaderName::from_static(HEADER_TRACEPARENT), tp_val);
        }
    }

    /// Attach `X-Request-ID` and `traceparent` headers onto an outgoing HTTP `Response`.
    pub fn apply_to_response(&self, response: &mut Response) {
        self.apply_to_header_map(response.headers_mut());
    }
}

/// Return the active task-local correlation when executing inside an HTTP request.
pub fn current_correlation() -> Option<RequestCorrelation> {
    CURRENT_CORRELATION.try_with(Clone::clone).ok()
}

/// Return the active task-local correlation or generate a fresh RFC 4122 UUIDv4 correlation.
pub fn current_or_fresh_correlation() -> RequestCorrelation {
    current_correlation().unwrap_or_else(RequestCorrelation::fresh)
}

/// Attach current task-local (or freshly generated) `X-Request-ID` + `traceparent` onto a `reqwest::RequestBuilder`.
pub fn apply_current_correlation(builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    current_or_fresh_correlation().apply_to_reqwest(builder)
}

/// Attach current task-local (or freshly generated) `X-Request-ID` + `traceparent` onto a `HeaderMap`.
pub fn apply_current_correlation_to_headers(headers: &mut HeaderMap) {
    current_or_fresh_correlation().apply_to_header_map(headers);
}

/// Optional structured response enrichment inserted by handlers into `Response::extensions()`
/// or recorded via task-local `record_current_*` helpers.
#[derive(Clone, Debug, Default)]
pub struct ResponseLogMeta {
    pub tenant_id: Option<String>,
    pub data_workspace_id: Option<String>,
    pub actor_type: Option<&'static str>,
    pub error_code: Option<String>,
}

fn update_current_log_meta(update: impl FnOnce(&mut RequestLogMetaState)) {
    let _ = CURRENT_LOG_META.try_with(|slot| {
        if let Ok(mut guard) = slot.inner.lock() {
            update(&mut guard);
        }
    });
}

pub fn record_current_tenant(tenant_id: &str) {
    if !tenant_id.is_empty() {
        update_current_log_meta(|s| s.meta.tenant_id = Some(tenant_id.to_owned()));
    }
}

pub fn record_current_error_code(error_code: &str) {
    if !error_code.is_empty() {
        update_current_log_meta(|s| {
            if s.meta.error_code.is_none() {
                s.meta.error_code = Some(error_code.to_owned());
            }
        });
    }
}

pub fn record_current_workspace(data_workspace_id: &str) {
    if !data_workspace_id.is_empty() {
        update_current_log_meta(|s| s.meta.data_workspace_id = Some(data_workspace_id.to_owned()));
    }
}

pub fn record_current_actor_type(actor_type: &'static str) {
    update_current_log_meta(|s| s.meta.actor_type = Some(actor_type));
}

pub fn record_current_matched_path(template: &str) {
    if !template.is_empty() {
        update_current_log_meta(|s| s.matched_path = Some(template.to_owned()));
    }
}

fn hash_pii_subject(raw: &str) -> String {
    let digest = Sha256::digest(raw.as_bytes());
    format!("sha256:{}", hex::encode(&digest[..8]))
}

/// Defense-in-depth scrubbing of any free-form string before JSON serialization.
/// Guarantees zero raw Bearer/Basic/ApiKey/Token credentials, JWTs, API keys, OpenBao/Age keys,
/// multi-cookies, DSNs, PEM blocks, email PII, or control chars in logs.
pub fn sanitize_log_text(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = clean.trim();
    if trimmed.contains("BEGIN ") && trimmed.contains("PRIVATE KEY") {
        return "[REDACTED_PEM]".to_owned();
    }
    let redacted = crate::redaction::Redactor::new(Vec::new()).text(trimmed);
    let redacted = crate::redaction::redact_pii_emails(&redacted);
    let mut words = Vec::new();
    let mut prev_auth_scheme = false;
    for token in redacted.split_whitespace() {
        if prev_auth_scheme {
            words.push("[REDACTED]");
            prev_auth_scheme = false;
            continue;
        }
        if token.eq_ignore_ascii_case("bearer") {
            words.push("Bearer");
            prev_auth_scheme = true;
            continue;
        }
        if token.eq_ignore_ascii_case("basic") || token.eq_ignore_ascii_case("apikey") {
            words.push(token);
            prev_auth_scheme = true;
            continue;
        }
        const TOKEN_SECRET_PREFIXES: &[&str] = &[
            "dckr_pat_",
            "dckr_oat_",
            "hvs.",
            "hvb.",
            "hvr.",
            "AGE-SECRET-KEY-",
            "glpat-",
            "ghp_",
            "xoxb-",
            "AKIA",
        ];
        let looks_secret = (token.starts_with("eyJ") && token.matches('.').count() >= 2)
            || (token.starts_with("sk-") && token.len() >= 16)
            || (token.starts_with("AIza") && token.len() >= 20)
            || TOKEN_SECRET_PREFIXES.iter().any(|p| token.starts_with(p));
        if looks_secret {
            words.push("[REDACTED]");
        } else {
            words.push(token);
        }
    }
    words.join(" ")
}

/// Recursively sanitize structured JSON values for safe NDJSON emission.
pub fn sanitize_log_value(key: Option<&str>, value: &Value) -> Value {
    if let Some(k) = key {
        let public_no_automount =
            k == "automountServiceAccountToken" && value == &Value::Bool(false);
        if crate::redaction::is_sensitive_log_key(k) && !public_no_automount {
            return Value::String("[REDACTED]".into());
        }
        if crate::redaction::is_pii_subject_key(k)
            && let Value::String(s) = value
        {
            return Value::String(hash_pii_subject(s));
        }
    }
    match value {
        Value::String(s) => Value::String(sanitize_log_text(s)),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (sanitize_log_text(k), sanitize_log_value(Some(k), v)))
                .collect(),
        ),
        Value::Array(items) => {
            let mut hide_next = false;
            Value::Array(
                items
                    .iter()
                    .map(|v| {
                        let hide = hide_next;
                        hide_next = v.as_str().is_some_and(|s| {
                            s.starts_with('-') && crate::redaction::is_sensitive_log_key(s)
                        });
                        if hide {
                            Value::String("[REDACTED]".into())
                        } else {
                            sanitize_log_value(None, v)
                        }
                    })
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// Sanitize an HTTP path for logging: strictly strip any query/fragment (`?` / `#`)
/// and control characters so `?code=`, `?token=`, `?ticket=`, `?state=` can never leak.
pub fn sanitize_http_path(raw_path: &str) -> String {
    let base = raw_path.split(['?', '#']).next().unwrap_or("/");
    let clean: String = base.chars().filter(|c| !c.is_control()).take(256).collect();
    if clean.is_empty() {
        "/".to_owned()
    } else {
        clean
    }
}

fn emit_json_object(obj: &Map<String, Value>, to_stderr: bool) {
    let Ok(line) = serde_json::to_string(&Value::Object(obj.clone())) else {
        return;
    };
    if let Some(cell) = TEST_LOG_SINK.get()
        && let Ok(guard) = cell.lock()
        && let Some(sink) = guard.as_ref()
        && let Ok(mut buf) = sink.lock()
    {
        buf.push(line.clone());
    }
    if to_stderr {
        let mut err = std::io::stderr().lock();
        let _ = writeln!(err, "{line}");
    } else {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{line}");
    }
}

fn build_service_event_map(
    service: &str,
    level: &str,
    message: &str,
    extra: &[(&str, Value)],
) -> Map<String, Value> {
    let normalized_level = match level {
        "debug" | "info" | "warn" | "error" => level,
        _ => "info",
    };
    let clean_message = sanitize_log_text(message);
    let explicit_event = extra
        .iter()
        .find(|(k, _)| *k == "event")
        .and_then(|(_, v)| v.as_str())
        .map(sanitize_log_text)
        .filter(|e| !e.is_empty());
    let mut map = Map::new();
    map.insert("timestamp".into(), json!(now_rfc3339_utc()));
    map.insert("level".into(), json!(normalized_level));
    map.insert("service".into(), json!(service));
    map.insert("version".into(), json!(runtime_version()));
    map.insert(
        "event".into(),
        json!(explicit_event.unwrap_or_else(|| clean_message.clone())),
    );
    map.insert("message".into(), json!(clean_message));
    for (k, v) in extra {
        if *k == "event" {
            continue;
        }
        map.insert((*k).to_owned(), sanitize_log_value(Some(k), v));
    }
    map
}

/// Emit a canonical OVPT NDJSON lifecycle/service event (`service.started`, `service.stopped`, etc.)
/// to `stdout`.
pub fn log_service_event(service: &str, level: &str, message: &str, extra: &[(&str, Value)]) {
    let map = build_service_event_map(service, level, message, extra);
    emit_json_object(&map, false);
}

/// Emit a canonical OVPT NDJSON fatal/panic event to `stderr` (never leaks raw secrets or PII).
pub fn log_service_event_stderr(
    service: &str,
    level: &str,
    message: &str,
    extra: &[(&str, Value)],
) {
    let map = build_service_event_map(service, level, message, extra);
    emit_json_object(&map, true);
}

fn emit_gateway_log_with(
    level: &str,
    message: &str,
    tenant_id: Option<&str>,
    data_workspace_id: Option<Uuid>,
) {
    let mut extra = Vec::with_capacity(3);
    if let Some(tenant) = tenant_id.filter(|t| !t.is_empty()) {
        extra.push(("tenant_id", json!(tenant)));
    }
    if let Some(dws) = data_workspace_id.filter(|id| !id.is_nil()) {
        let dws_str = dws.to_string();
        extra.push(("workspace_id", json!(dws_str)));
        extra.push(("data_workspace_id", json!(dws_str)));
    }
    log_service_event(SERVICE_GATEWAY, level, message, &extra);
}

pub(crate) fn gateway_warn(message: &str) {
    log_service_event(SERVICE_GATEWAY, "warn", message, &[]);
}

pub(crate) fn gateway_warn_with(
    message: &str,
    tenant_id: Option<&str>,
    data_workspace_id: Option<Uuid>,
) {
    emit_gateway_log_with("warn", message, tenant_id, data_workspace_id);
}

pub(crate) fn gateway_error(message: &str) {
    log_service_event(SERVICE_GATEWAY, "error", message, &[]);
}

pub(crate) fn gateway_error_with(
    message: &str,
    tenant_id: Option<&str>,
    data_workspace_id: Option<Uuid>,
) {
    emit_gateway_log_with("error", message, tenant_id, data_workspace_id);
}

fn default_error_code(status: StatusCode) -> Option<&'static str> {
    match status.as_u16() {
        400 => Some("HTTP_400_BAD_REQUEST"),
        401 => Some("HTTP_401_UNAUTHORIZED"),
        403 => Some("HTTP_403_FORBIDDEN"),
        404 => Some("HTTP_404_NOT_FOUND"),
        405 => Some("HTTP_405_METHOD_NOT_ALLOWED"),
        408 => Some("HTTP_408_REQUEST_TIMEOUT"),
        409 => Some("HTTP_409_CONFLICT"),
        413 => Some("HTTP_413_PAYLOAD_TOO_LARGE"),
        422 => Some("HTTP_422_UNPROCESSABLE_ENTITY"),
        428 => Some("HTTP_428_PRECONDITION_REQUIRED"),
        429 => Some("HTTP_429_TOO_MANY_REQUESTS"),
        500 => Some("HTTP_500_INTERNAL_ERROR"),
        502 => Some("HTTP_502_BAD_GATEWAY"),
        503 => Some("HTTP_503_SERVICE_UNAVAILABLE"),
        504 => Some("HTTP_504_GATEWAY_TIMEOUT"),
        code if code >= 500 => Some("HTTP_5XX_SERVER_ERROR"),
        code if code >= 400 => Some("HTTP_4XX_CLIENT_ERROR"),
        _ => None,
    }
}

fn infer_actor_type(path: &str, headers: &HeaderMap) -> &'static str {
    if matches!(
        path,
        "/healthz"
            | "/readyz"
            | "/livez"
            | "/version"
            | "/api/version"
            | "/version.json"
            | "/api/v1/status"
            | "/api/v1/gateway/status"
    ) {
        return "system";
    }
    if path.starts_with("/api/v1/installations") || path == "/v1" || path.starts_with("/v1/") {
        return "service";
    }
    if path.starts_with("/control/") || path == "/control" {
        return "worker";
    }
    if path.starts_with("/api/v1/human")
        || path.starts_with("/auth/oidc")
        || path.starts_with("/ui-proxy/")
    {
        let has_auth =
            headers.contains_key(header::AUTHORIZATION) || headers.contains_key(header::COOKIE);
        return if has_auth { "user" } else { "anonymous" };
    }
    "anonymous"
}

fn log_level_for_status(status: StatusCode) -> &'static str {
    if status.is_server_error() {
        "error"
    } else if status.is_client_error() {
        "warn"
    } else {
        "info"
    }
}

fn merge_log_meta(
    resp_meta: Option<ResponseLogMeta>,
    slot_meta: ResponseLogMeta,
) -> ResponseLogMeta {
    match resp_meta {
        Some(resp) => ResponseLogMeta {
            tenant_id: resp.tenant_id.or(slot_meta.tenant_id),
            data_workspace_id: resp.data_workspace_id.or(slot_meta.data_workspace_id),
            actor_type: resp.actor_type.or(slot_meta.actor_type),
            error_code: resp.error_code.or(slot_meta.error_code),
        },
        None => slot_meta,
    }
}

/// Axum middleware enforcing Mandat 45 + M333 on every HTTP surface (`ingress`, `http-relay`,
/// `dashboard`, `gateway`, `model-ingress`):
/// - Validates or initializes `(request_id, trace_id, span_id, parent_span_id)`.
/// - Injects `RequestCorrelation` into `request.extensions()` and task-local `CURRENT_CORRELATION`.
/// - Attaches `X-Request-ID` and `traceparent` on EVERY HTTP response.
/// - Emits 1 compact OVPT NDJSON line on stdout (suppressing routine 200 `/healthz` and `/readyz`
///   Kubelet probes unless the caller explicitly sent `X-Request-ID`).
pub async fn http_observability_middleware(
    service: &'static str,
    mut request: Request,
    next: Next,
) -> Response {
    let started = Instant::now();
    let method = request.method().as_str().to_owned();
    let raw_path = sanitize_http_path(request.uri().path());
    let corr = RequestCorrelation::from_headers(request.headers());
    let default_actor = infer_actor_type(&raw_path, request.headers());
    let header_data_workspace_id = request
        .headers()
        .get(HEADER_DATA_WORKSPACE_ID)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|raw| {
            Uuid::parse_str(raw)
                .ok()
                .filter(|id| !id.is_nil() && id.to_string() == raw)
        })
        .map(|id| id.to_string());
    let slot = RequestLogMetaSlot::default();
    request.extensions_mut().insert(corr.clone());
    request.extensions_mut().insert(slot.clone());

    let mut response = CURRENT_CORRELATION
        .scope(
            corr.clone(),
            CURRENT_LOG_META.scope(slot.clone(), next.run(request)),
        )
        .await;
    let status = response.status();
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    corr.apply_to_response(&mut response);

    // Avoid flooding VictoriaLogs with routine Kubelet /healthz & /readyz probes,
    // while still logging probe failures or explicitly traced probe requests.
    let suppress_routine_probe = matches!(raw_path.as_str(), "/healthz" | "/readyz")
        && status == StatusCode::OK
        && !corr.explicit_request_id;
    if !suppress_routine_probe {
        let slot_state = slot.snapshot();
        let path = slot_state
            .matched_path
            .as_deref()
            .map(sanitize_http_path)
            .unwrap_or(raw_path);
        let meta = merge_log_meta(
            response.extensions().get::<ResponseLogMeta>().cloned(),
            slot_state.meta,
        );
        let actor_type = meta.actor_type.unwrap_or(default_actor);
        let mut map = Map::new();
        map.insert("timestamp".into(), json!(now_rfc3339_utc()));
        map.insert("level".into(), json!(log_level_for_status(status)));
        map.insert("service".into(), json!(service));
        map.insert("version".into(), json!(runtime_version()));
        map.insert("event".into(), json!("http.request.completed"));
        map.insert("message".into(), json!("http.request.completed"));
        map.insert("request_id".into(), json!(corr.request_id));
        map.insert("trace_id".into(), json!(corr.trace_id));
        map.insert("span_id".into(), json!(corr.span_id));
        if let Some(parent) = &corr.parent_span_id {
            map.insert("parent_span_id".into(), json!(parent));
        }
        if let Some(tenant) = meta.tenant_id.as_deref()
            && !tenant.is_empty()
        {
            map.insert("tenant_id".into(), json!(sanitize_log_text(tenant)));
        }
        if let Some(dws) = meta
            .data_workspace_id
            .as_deref()
            .or(header_data_workspace_id.as_deref())
            && !dws.is_empty()
        {
            let safe_dws = sanitize_log_text(dws);
            map.insert("workspace_id".into(), json!(safe_dws));
            map.insert("data_workspace_id".into(), json!(safe_dws));
        }
        map.insert("actor_type".into(), json!(actor_type));
        map.insert("method".into(), json!(method));
        map.insert("http_method".into(), json!(method));
        map.insert("path".into(), json!(path));
        map.insert("http_path".into(), json!(path));
        map.insert("status".into(), json!(status.as_u16()));
        map.insert("http_status".into(), json!(status.as_u16()));
        map.insert("duration_ms".into(), json!(duration_ms));
        if let Some(code) = meta
            .error_code
            .as_deref()
            .or_else(|| default_error_code(status))
        {
            map.insert("error_code".into(), json!(code));
        }
        emit_json_object(&map, false);
    }

    response
}

/// Extract correlation from `request.extensions()` or fall back to headers if middleware was bypassed.
pub fn correlation_from_request(request: &Request) -> RequestCorrelation {
    request
        .extensions()
        .get::<RequestCorrelation>()
        .cloned()
        .unwrap_or_else(|| RequestCorrelation::from_headers(request.headers()))
}

#[cfg(test)]
#[path = "observability_tests.rs"]
mod tests;
