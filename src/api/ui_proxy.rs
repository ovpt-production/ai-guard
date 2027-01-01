//! Zero-Trust Web UI Reverse Proxy for Persistent Unleash Workspaces (Mandat 41).
//!
//! Surface mounted ONLY when Mode 2 AIFM is active (`state.aifm.is_some()`):
//! - `GET|POST /ui-proxy/workspaces/{workspace_id}/_auth/exchange` (launch page, ticket exchange)
//! - `ANY      /ui-proxy/workspaces/{workspace_id}` with or without a trailing slash
//! - `ANY      /ui-proxy/workspaces/{workspace_id}/{*rest}`
//!
//! Security guarantees:
//! - Single-use `ui-ticket` exchanged atomically into an `HttpOnly; Secure; SameSite=Strict`
//!   `__Secure-aiguard_ws_ui` cookie bound cryptographically to `(tenant_id, owner_principal_id,
//!   workspace_id, generation)`.
//! - Every HTTP request, SSE stream, and WebSocket upgrade re-verifies session validity,
//!   exact workspace/owner/tenant scope (zero IDOR -> `403`), `RUNNING` state, and live
//!   `KillSwitchCoordinator` status.
//! - Subscribes to both `AifmService::subscribe_workspace_ui_revocations()` (pause/kill)
//!   and `KillSwitchCoordinator::subscribe()` (GuardPort revocations) to tear down live
//!   WebSockets (`CloseCode::Policy 1008`) and SSE streams immediately upon revocation.
//! - Strips all browser `Cookie`, `Authorization`, and client-supplied `x-aiguard-*` headers
//!   before injecting HMAC-SHA256 signed `x-aiguard-*` identity headers for `unleash-web`.

mod launch;
mod lifetime;

use super::GatewayState;
use super::aifm::BODY_READ_TIMEOUT;
use crate::aifm::persistent_workspaces::{
    AIGUARD_PROXY_AUTH_VERSION_V3, HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256,
    HEADER_AIGUARD_NONCE, UI_PROXY_COOKIE_NAME, UI_PROXY_PATH_PREFIX, UiProxyAccessError,
    VerifiedUiProxySessionV1, generate_proxy_request_nonce, sha256_hex_lowercase,
    sign_proxy_request_headers_v3,
};
use crate::guard_v1::kill_switch::{KillSwitchRecord, KillSwitchScope};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message as WsMessage,
        protocol::{CloseFrame, Role, frame::coding::CloseCode},
    },
};
use uuid::Uuid;

const WS_RFC6455_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

fn derive_ws_accept_key(client_key: &[u8]) -> String {
    let mut ctx = digest::Context::new(&digest::SHA1_FOR_LEGACY_USE_ONLY);
    ctx.update(client_key);
    ctx.update(WS_RFC6455_GUID);
    BASE64_STANDARD.encode(ctx.finish().as_ref())
}

fn generate_ws_client_key() -> Result<String, ()> {
    let mut nonce = [0u8; 16];
    SystemRandom::new().fill(&mut nonce).map_err(|_| ())?;
    Ok(BASE64_STANDARD.encode(nonce))
}

/// Perform a bounded RFC 6455 HTTP/1.1 WebSocket client upgrade on `tcp` with the
/// AI-Guard signed identity headers, returning the negotiated `Sec-WebSocket-Protocol`
/// (if any) and the upgraded `WebSocketStream<TcpStream>`.
async fn connect_upstream_websocket(
    mut tcp: TcpStream,
    host_header: &str,
    target_path: &str,
    subprotocol: Option<&str>,
    signed_headers: &[(&'static str, String)],
) -> Result<(WebSocketStream<TcpStream>, Option<String>), ()> {
    // CDX-GUARD-004: Validate upstream target path & authority via `http::Uri`
    // to prevent request-line smuggling or CR/LF injection.
    if host_header
        .chars()
        .any(|c| c == '\r' || c == '\n' || c.is_control() || c.is_whitespace())
        || target_path
            .chars()
            .any(|c| c == '\r' || c == '\n' || c.is_control() || c.is_whitespace())
    {
        return Err(());
    }
    let validated_uri = axum::http::Uri::builder()
        .scheme("http")
        .authority(host_header)
        .path_and_query(target_path)
        .build()
        .map_err(|_| ())?;
    let safe_path_and_query = validated_uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .ok_or(())?;

    let ws_key = generate_ws_client_key()?;
    let expected_accept = derive_ws_accept_key(ws_key.as_bytes());
    let mut req = format!(
        "GET {safe_path_and_query} HTTP/1.1\r\n\
         Host: {host_header}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {ws_key}\r\n\
         Sec-WebSocket-Version: 13\r\n"
    );
    if let Some(proto) = subprotocol
        && !proto
            .chars()
            .any(|c| c == '\r' || c == '\n' || c.is_control())
    {
        req.push_str("Sec-WebSocket-Protocol: ");
        req.push_str(proto);
        req.push_str("\r\n");
    }
    for (k, v) in signed_headers {
        if !v.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) {
            req.push_str(k);
            req.push_str(": ");
            req.push_str(v);
            req.push_str("\r\n");
        }
    }
    req.push_str("\r\n");
    tcp.write_all(req.as_bytes()).await.map_err(|_| ())?;
    tcp.flush().await.map_err(|_| ())?;

    // Read HTTP/1.1 101 Switching Protocols response headers (bounded to 8 KiB).
    let mut resp_buf = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    let header_end = loop {
        if resp_buf.len() >= 8192 {
            return Err(());
        }
        let n = tcp.read(&mut byte).await.map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        resp_buf.push(byte[0]);
        if resp_buf.ends_with(b"\r\n\r\n") {
            break resp_buf.len();
        }
    };
    let mut headers = [httparse::EMPTY_HEADER; 32];
    let mut parsed = httparse::Response::new(&mut headers);
    let status = parsed.parse(&resp_buf[..header_end]).map_err(|_| ())?;
    if !status.is_complete() || parsed.code != Some(101) {
        return Err(());
    }
    let mut accept_ok = false;
    let mut negotiated_proto = None;
    for h in parsed.headers {
        if h.name.eq_ignore_ascii_case("sec-websocket-accept")
            && std::str::from_utf8(h.value).ok().map(str::trim) == Some(expected_accept.as_str())
        {
            accept_ok = true;
        } else if h.name.eq_ignore_ascii_case("sec-websocket-protocol")
            && let Ok(p) = std::str::from_utf8(h.value)
        {
            negotiated_proto = Some(p.trim().to_owned());
        }
    }
    if !accept_ok {
        return Err(());
    }
    let ws = WebSocketStream::from_raw_socket(tcp, Role::Client, None).await;
    Ok((ws, negotiated_proto))
}

pub(super) const UI_PROXY_EXCHANGE_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/exchange";
pub(super) const UI_PROXY_LAUNCH_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/launch";
pub(super) const UI_PROXY_LAUNCH_JS_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/launch.js";
pub(super) const UI_PROXY_LAUNCH_CSS_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/launch.css";
pub(super) const UI_PROXY_LAUNCH_ASSET_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/assets/{asset}";
pub(super) const UI_PROXY_READINESS_TEMPLATE: &str =
    "/ui-proxy/workspaces/{workspace_id}/_auth/readiness";
pub(super) const UI_PROXY_ROOT_TEMPLATE: &str = "/ui-proxy/workspaces/{workspace_id}";
const UI_PROXY_INDEX_TEMPLATE: &str = "/ui-proxy/workspaces/{workspace_id}/";
pub(super) const UI_PROXY_WILDCARD_TEMPLATE: &str = "/ui-proxy/workspaces/{workspace_id}/{*rest}";

/// Strict zero-inline CSP for the UX-23 same-origin interstitial launch page and its assets.
pub(super) const UI_PROXY_LAUNCH_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const LAUNCH_JS_SOURCE: &str = include_str!("ui_proxy/launch.js");
const LAUNCH_CSS_SOURCE: &str = include_str!("ui_proxy/launch.css");
const ASSET_LOGO_LIGHT_WEBP: &[u8] = include_bytes!("ui_proxy/assets/ai-guard-light.webp");
const ASSET_LOGO_DARK_WEBP: &[u8] = include_bytes!("ui_proxy/assets/ai-guard-dark.webp");
const ASSET_LOGO_LIGHT_PNG: &[u8] = include_bytes!("ui_proxy/assets/ai-guard-light.png");
const ASSET_LOGO_DARK_PNG: &[u8] = include_bytes!("ui_proxy/assets/ai-guard-dark.png");
const ASSET_FAVICON_SVG: &[u8] = include_bytes!("ui_proxy/assets/favicon.svg");
const ASSET_FAVICON_ICO: &[u8] = include_bytes!("ui_proxy/assets/favicon.ico");
const ASSET_FAVICON_32_PNG: &[u8] = include_bytes!("ui_proxy/assets/favicon-32x32.png");
const ASSET_APPLE_TOUCH_ICON_PNG: &[u8] = include_bytes!("ui_proxy/assets/apple-touch-icon.png");

/// CSP for `/ui-proxy/workspaces/{workspace_id}/*`. It replaces the `unleash-web` CSP, so it must
/// stay at least as strict; CSP3 `'self'` already covers same-origin WebSockets and SSE. The
/// `style-src` hash is React Aria's static `usePress` style (A04-102), as in `unleash-web`
/// `STRICT_CSP`. PISTE-GUARD-04: `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`.
pub(super) const UI_PROXY_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o='; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const MAX_EXCHANGE_BODY_BYTES: usize = 4 * 1024;
/// CLDB-109: anonymous exchange bodies awaited at once, a quarter of the public listener.
const MAX_PENDING_EXCHANGE_BODIES: usize = 64;
const MAX_PROXY_BODY_BYTES: usize = 4 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const UPSTREAM_READ_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExchangeTicketBody {
    ticket: String,
    #[serde(default)]
    data_workspace_id: Option<Uuid>,
}

pub(super) fn routes() -> Router<GatewayState> {
    Router::new()
        // PISTE-GUARD-04: ticket exchange is strictly POST-only. `GET` serves the static page that
        // sends this POST after a click; it never reads a ticket.
        .route(
            UI_PROXY_EXCHANGE_TEMPLATE,
            post(exchange_ticket_post).get(launch::page),
        )
        // UX-23: same-origin interstitial launch handoff on ws_origin (zero inline JS/CSS).
        .route(UI_PROXY_LAUNCH_TEMPLATE, get(launch_page_get))
        .route(UI_PROXY_LAUNCH_JS_TEMPLATE, get(launch_js_get))
        .route(UI_PROXY_LAUNCH_CSS_TEMPLATE, get(launch_css_get))
        .route(UI_PROXY_LAUNCH_ASSET_TEMPLATE, get(launch_asset_get))
        .route(UI_PROXY_READINESS_TEMPLATE, get(readiness_get))
        .route(UI_PROXY_ROOT_TEMPLATE, any(proxy_workspace_root))
        .route(UI_PROXY_INDEX_TEMPLATE, any(proxy_workspace_root))
        .route(UI_PROXY_WILDCARD_TEMPLATE, any(proxy_workspace_subpath))
        .layer(Extension(Arc::new(Semaphore::new(
            MAX_PENDING_EXCHANGE_BODIES,
        ))))
}

pub(super) fn is_ui_proxy_template(template: &str) -> bool {
    matches!(
        template,
        UI_PROXY_EXCHANGE_TEMPLATE
            | UI_PROXY_LAUNCH_TEMPLATE
            | UI_PROXY_LAUNCH_JS_TEMPLATE
            | UI_PROXY_LAUNCH_CSS_TEMPLATE
            | UI_PROXY_LAUNCH_ASSET_TEMPLATE
            | UI_PROXY_READINESS_TEMPLATE
            | UI_PROXY_ROOT_TEMPLATE
            | UI_PROXY_INDEX_TEMPLATE
            | UI_PROXY_WILDCARD_TEMPLATE
    )
}

/// PISTE-GUARD-04 + AUI-3553: `/_auth/launch` rejects arbitrary query strings (never allowing
/// `?ticket=...` in URLs/logs), admitting only an explicit `lang=fr` or `lang=en` hint.
pub(super) fn parse_allowed_launch_query(query: Option<&str>) -> Result<Option<&'static str>, ()> {
    match query {
        None => Ok(None),
        Some("lang=fr") => Ok(Some("fr")),
        Some("lang=en") => Ok(Some("en")),
        Some(_) => Err(()),
    }
}

pub(super) fn is_allowed_launch_query(query: Option<&str>) -> bool {
    parse_allowed_launch_query(query).is_ok()
}

pub(super) fn is_launch_page_path(path: &str) -> bool {
    let Some(tail) = path
        .strip_prefix(UI_PROXY_PATH_PREFIX)
        .and_then(|rest| rest.strip_prefix('/'))
    else {
        return false;
    };
    let Some((raw_id, suffix)) = tail.split_once('/') else {
        return false;
    };
    suffix == "_auth/launch" && parse_workspace_id(raw_id).is_some()
}

pub(super) fn is_ui_proxy_path(path: &str) -> bool {
    path.strip_prefix(UI_PROXY_PATH_PREFIX)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

/// OPUS-033: canonical workspace targeted by a `/ui-proxy/workspaces/{id}/…` path.
pub(super) fn workspace_id_from_path(path: &str) -> Option<Uuid> {
    let tail = path.strip_prefix(UI_PROXY_PATH_PREFIX)?.strip_prefix('/')?;
    parse_workspace_id(tail.split('/').next()?)
}

fn parse_workspace_id(raw: &str) -> Option<Uuid> {
    let parsed = Uuid::parse_str(raw).ok()?;
    if parsed.is_nil() || parsed.to_string() != raw {
        return None;
    }
    Some(parsed)
}

fn invalid_workspace_id_response() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": "invalid_workspace_id" })),
    )
        .into_response()
}

fn access_error_response(err: UiProxyAccessError) -> Response {
    match err {
        UiProxyAccessError::Unauthorized(reason) => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "reason": reason })),
        )
            .into_response(),
        UiProxyAccessError::Forbidden(reason) => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "reason": reason })),
        )
            .into_response(),
        UiProxyAccessError::Unavailable(reason) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "service_unavailable", "reason": reason })),
        )
            .into_response(),
    }
}

fn apply_ui_proxy_security_headers(response: &mut Response) {
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(UI_PROXY_CSP),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000; includeSubDomains"),
    );
    if !headers.contains_key(header::CACHE_CONTROL) {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
}

fn apply_launch_security_headers(response: &mut Response) {
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(UI_PROXY_LAUNCH_CSP),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000; includeSubDomains"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

fn extract_ovpt_theme(headers: &HeaderMap) -> &'static str {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((name, value)) = trimmed.split_once('=')
                && name.trim() == "ovpt_theme"
            {
                let normalized = value.trim();
                if normalized.eq_ignore_ascii_case("dark") {
                    return "dark";
                }
                if normalized.eq_ignore_ascii_case("light") {
                    return "light";
                }
                if normalized.eq_ignore_ascii_case("system") {
                    return "system";
                }
            }
        }
    }
    "light"
}

fn extract_ovpt_lang(headers: &HeaderMap, query_lang: Option<&'static str>) -> &'static str {
    if let Some(lang) = query_lang {
        return lang;
    }
    let parse_lang = |value: &str| -> Option<&'static str> {
        let normalized = value.trim().to_ascii_lowercase();
        if normalized == "en" || normalized.starts_with("en-") {
            Some("en")
        } else if normalized == "fr" || normalized.starts_with("fr-") {
            Some("fr")
        } else {
            None
        }
    };
    let mut legacy_lang: Option<&'static str> = None;
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((name, value)) = trimmed.split_once('=') {
                let cookie_name = name.trim();
                if cookie_name == "ovpt_locale"
                    && let Some(lang) = parse_lang(value)
                {
                    return lang;
                }
                if cookie_name == "ovpt_lang"
                    && legacy_lang.is_none()
                    && let Some(lang) = parse_lang(value)
                {
                    legacy_lang = Some(lang);
                }
            }
        }
    }
    if let Some(lang) = legacy_lang {
        return lang;
    }
    let mut best_lang: Option<&'static str> = None;
    let mut best_q: f32 = -1.0;
    for val in headers.get_all(header::ACCEPT_LANGUAGE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(',') {
            let mut segs = part.trim().split(';');
            let Some(tag) = segs.next().map(str::trim) else {
                continue;
            };
            let lower = tag.to_ascii_lowercase();
            let candidate = if lower == "en" || lower.starts_with("en-") {
                Some("en")
            } else if lower == "fr" || lower.starts_with("fr-") {
                Some("fr")
            } else {
                None
            };
            let Some(lang) = candidate else {
                continue;
            };
            let mut q = 1.0_f32;
            for param in segs {
                let trimmed = param.trim();
                if let Some(q_raw) = trimmed
                    .strip_prefix("q=")
                    .or_else(|| trimmed.strip_prefix("Q="))
                    && let Ok(parsed) = q_raw.trim().parse::<f32>()
                    && parsed.is_finite()
                {
                    q = parsed.clamp(0.0, 1.0);
                }
            }
            if q > 0.0 && q > best_q {
                best_q = q;
                best_lang = Some(lang);
            }
        }
    }
    best_lang.unwrap_or("fr")
}

fn escape_html_attr(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

struct LaunchCopy {
    title: &'static str,
    pill: &'static str,
    heading: &'static str,
    default_context: &'static str,
    subtitle: &'static str,
    initial_status: &'static str,
    step_checking: &'static str,
    step_pod_starting: &'static str,
    step_workspace_mounting: &'static str,
    step_ui_booting: &'static str,
    step_ready: &'static str,
    state_active: &'static str,
    state_pending: &'static str,
    noscript_title: &'static str,
    noscript_detail: &'static str,
    return_label: &'static str,
    details_summary: &'static str,
    details_id_label: &'static str,
    details_mode_label: &'static str,
    details_mode_value: &'static str,
}

fn launch_copy(lang: &str) -> LaunchCopy {
    if lang == "en" {
        LaunchCopy {
            title: "OVPT · AI-Guard — Opening Unleash Workspace",
            pill: "Secure connection",
            heading: "Opening your Unleash workspace",
            default_context: "Isolated Unleash workspace",
            subtitle: "Checking workspace availability and establishing your session.",
            initial_status: "Checking workspace availability…",
            step_checking: "Checking workspace availability",
            step_pod_starting: "Starting isolated container",
            step_workspace_mounting: "Mounting persistent storage and skills",
            step_ui_booting: "Starting Unleash interface",
            step_ready: "Validating single-use access ticket",
            state_active: " — In progress",
            state_pending: " — Pending",
            noscript_title: "JavaScript is required to open this workspace",
            noscript_detail: "The launch verification script cannot start while JavaScript is disabled on this origin. Enable JavaScript, then return to AI-Guard to reopen your workspace.",
            return_label: "Back to AI-Guard",
            details_summary: "Technical details",
            details_id_label: "Workspace identifier",
            details_mode_label: "Transfer mode",
            details_mode_value: "Same-origin (single-use ticket)",
        }
    } else {
        LaunchCopy {
            title: "OVPT · AI-Guard — Ouverture de l’espace Unleash",
            pill: "Connexion sécurisée",
            heading: "Ouverture de votre espace Unleash",
            default_context: "Espace Unleash isolé",
            subtitle: "Vérification de la disponibilité de l’espace et établissement de votre session.",
            initial_status: "Vérification de la disponibilité de l’espace…",
            step_checking: "Vérification de la disponibilité de l’espace",
            step_pod_starting: "Démarrage du conteneur isolé",
            step_workspace_mounting: "Montage du volume persistant et des compétences",
            step_ui_booting: "Démarrage de l’interface Unleash",
            step_ready: "Validation du ticket à usage unique",
            state_active: " — En cours",
            state_pending: " — En attente",
            noscript_title: "JavaScript est requis pour ouvrir cet espace",
            noscript_detail: "Le script de vérification ne peut pas démarrer sans JavaScript sur cette origine. Activez JavaScript puis revenez sur AI-Guard pour relancer l’ouverture.",
            return_label: "Retour vers AI-Guard",
            details_summary: "Détails techniques",
            details_id_label: "Identifiant de l’espace",
            details_mode_label: "Mode de transfert",
            details_mode_value: "Même origine (ticket à usage unique)",
        }
    }
}

fn render_launch_html(
    workspace_id: Uuid,
    theme_pref: &str,
    lang: &str,
    return_url: &str,
) -> String {
    let ws = workspace_id.to_string();
    let safe_return = escape_html_attr(return_url);
    let css_href = format!("{UI_PROXY_PATH_PREFIX}/{ws}/_auth/launch.css");
    let js_src = format!("{UI_PROXY_PATH_PREFIX}/{ws}/_auth/launch.js");
    let asset_base = format!("{UI_PROXY_PATH_PREFIX}/{ws}/_auth/assets");
    let copy = launch_copy(lang);
    let (html_theme_attrs, color_scheme_meta) = match theme_pref {
        "dark" => ("data-theme=\"dark\" data-theme-preference=\"dark\"", "dark"),
        "system" => ("data-theme-preference=\"system\"", "light dark"),
        _ => (
            "data-theme=\"light\" data-theme-preference=\"light\"",
            "light",
        ),
    };
    format!(
        "<!DOCTYPE html>\n\
<html lang=\"{lang}\" {html_theme_attrs}>\n\
<head>\n\
  <meta charset=\"utf-8\">\n\
  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
  <meta name=\"color-scheme\" content=\"{color_scheme_meta}\">\n\
  <meta name=\"referrer\" content=\"no-referrer\">\n\
  <title>{title}</title>\n\
  <link rel=\"icon\" type=\"image/svg+xml\" href=\"{asset_base}/favicon.svg\">\n\
  <link rel=\"icon\" href=\"{asset_base}/favicon.ico\" sizes=\"32x32\">\n\
  <link rel=\"icon\" type=\"image/png\" sizes=\"32x32\" href=\"{asset_base}/favicon-32x32.png\">\n\
  <link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"{asset_base}/apple-touch-icon.png\">\n\
  <link rel=\"stylesheet\" href=\"{css_href}\">\n\
  <script src=\"{js_src}\" defer></script>\n\
</head>\n\
<body>\n\
  <main class=\"launch-shell\">\n\
    <section id=\"launch-card\" class=\"launch-card\" data-workspace-id=\"{ws}\" data-stage=\"checking\" aria-labelledby=\"launch-title\">\n\
      <div class=\"launch-brand\">\n\
        <span class=\"launch-brand-mark\">\n\
          <picture class=\"launch-brand-light\">\n\
            <source srcset=\"{asset_base}/ai-guard-light.webp\" type=\"image/webp\">\n\
            <img src=\"{asset_base}/ai-guard-light.png\" alt=\"OVPT · AI-Guard\" class=\"launch-brand-img\" decoding=\"async\">\n\
          </picture>\n\
          <picture class=\"launch-brand-dark\">\n\
            <source srcset=\"{asset_base}/ai-guard-dark.webp\" type=\"image/webp\">\n\
            <img src=\"{asset_base}/ai-guard-dark.png\" alt=\"OVPT · AI-Guard\" class=\"launch-brand-img\" decoding=\"async\">\n\
          </picture>\n\
        </span>\n\
        <span id=\"launch-pill\" class=\"launch-pill\">{pill}</span>\n\
      </div>\n\
      <h1 id=\"launch-title\" class=\"launch-title\">{heading}</h1>\n\
      <p id=\"launch-workspace-context\" class=\"launch-context\">{default_context}</p>\n\
      <p id=\"launch-subtitle\" class=\"launch-subtitle\">{subtitle}</p>\n\
      <div class=\"launch-progress-wrap\" aria-hidden=\"true\">\n\
        <div class=\"launch-progress-track\">\n\
          <div class=\"launch-progress-fill\"></div>\n\
        </div>\n\
      </div>\n\
      <div class=\"launch-status-row\" aria-live=\"polite\">\n\
        <span class=\"launch-spinner\" aria-hidden=\"true\"></span>\n\
        <span id=\"launch-status-text\">{initial_status}</span>\n\
      </div>\n\
      <ol class=\"launch-steps\">\n\
        <li class=\"launch-step\" data-step=\"checking\" data-status=\"active\" aria-current=\"step\"><span class=\"launch-step-dot\" aria-hidden=\"true\"></span><span class=\"launch-step-label\">{step_checking}</span><span class=\"sr-only launch-step-state\">{state_active}</span></li>\n\
        <li class=\"launch-step\" data-step=\"pod_starting\" data-status=\"pending\" hidden><span class=\"launch-step-dot\" aria-hidden=\"true\"></span><span class=\"launch-step-label\">{step_pod_starting}</span><span class=\"sr-only launch-step-state\">{state_pending}</span></li>\n\
        <li class=\"launch-step\" data-step=\"workspace_mounting\" data-status=\"pending\" hidden><span class=\"launch-step-dot\" aria-hidden=\"true\"></span><span class=\"launch-step-label\">{step_workspace_mounting}</span><span class=\"sr-only launch-step-state\">{state_pending}</span></li>\n\
        <li class=\"launch-step\" data-step=\"ui_booting\" data-status=\"pending\" hidden><span class=\"launch-step-dot\" aria-hidden=\"true\"></span><span class=\"launch-step-label\">{step_ui_booting}</span><span class=\"sr-only launch-step-state\">{state_pending}</span></li>\n\
        <li class=\"launch-step\" data-step=\"ready\" data-status=\"pending\"><span class=\"launch-step-dot\" aria-hidden=\"true\"></span><span class=\"launch-step-label\">{step_ready}</span><span class=\"sr-only launch-step-state\">{state_pending}</span></li>\n\
      </ol>\n\
      <noscript>\n\
        <div class=\"launch-noscript\" role=\"alert\">\n\
          <p class=\"launch-error-title\">{noscript_title}</p>\n\
          <p class=\"launch-error-detail\">{noscript_detail}</p>\n\
        </div>\n\
      </noscript>\n\
      <div id=\"launch-error\" class=\"launch-error\" role=\"alert\" hidden>\n\
        <p id=\"launch-error-title\" class=\"launch-error-title\"></p>\n\
        <p id=\"launch-error-detail\" class=\"launch-error-detail\"></p>\n\
      </div>\n\
      <div class=\"launch-actions\">\n\
        <a id=\"launch-return-link\" class=\"launch-btn launch-btn-secondary\" href=\"{safe_return}\" rel=\"noopener noreferrer\">{return_label}</a>\n\
      </div>\n\
      <details class=\"launch-details\">\n\
        <summary id=\"launch-details-summary\">{details_summary}</summary>\n\
        <dl class=\"launch-details-list\">\n\
          <dt id=\"launch-details-id-label\">{details_id_label}</dt>\n\
          <dd><code class=\"launch-code\">{ws}</code></dd>\n\
          <dt id=\"launch-details-mode-label\">{details_mode_label}</dt>\n\
          <dd id=\"launch-details-mode-value\">{details_mode_value}</dd>\n\
        </dl>\n\
      </details>\n\
    </section>\n\
  </main>\n\
</body>\n\
</html>\n",
        title = copy.title,
        pill = copy.pill,
        heading = copy.heading,
        default_context = copy.default_context,
        subtitle = copy.subtitle,
        initial_status = copy.initial_status,
        step_checking = copy.step_checking,
        step_pod_starting = copy.step_pod_starting,
        step_workspace_mounting = copy.step_workspace_mounting,
        step_ui_booting = copy.step_ui_booting,
        step_ready = copy.step_ready,
        state_active = copy.state_active,
        state_pending = copy.state_pending,
        noscript_title = copy.noscript_title,
        noscript_detail = copy.noscript_detail,
        return_label = copy.return_label,
        details_summary = copy.details_summary,
        details_id_label = copy.details_id_label,
        details_mode_label = copy.details_mode_label,
        details_mode_value = copy.details_mode_value,
    )
}

async fn launch_page_get(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if state.aifm.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(workspace_id) = parse_workspace_id(&workspace_raw) else {
        return invalid_workspace_id_response();
    };
    let Ok(query_lang) = parse_allowed_launch_query(uri.query()) else {
        let mut resp = (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "query_not_allowed" })),
        )
            .into_response();
        apply_launch_security_headers(&mut resp);
        return resp;
    };
    let theme = extract_ovpt_theme(&headers);
    let lang = extract_ovpt_lang(&headers, query_lang);
    let return_url = state
        .oidc
        .as_ref()
        .map(|o| o.config.web_origin.as_str())
        .unwrap_or("/");
    let html = render_launch_html(workspace_id, theme, lang, return_url);
    let mut resp = (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        )],
        html,
    )
        .into_response();
    apply_launch_security_headers(&mut resp);
    resp
}

fn lookup_launch_asset(name: &str) -> Option<(&'static str, &'static [u8])> {
    match name {
        "ai-guard-light.webp" => Some(("image/webp", ASSET_LOGO_LIGHT_WEBP)),
        "ai-guard-dark.webp" => Some(("image/webp", ASSET_LOGO_DARK_WEBP)),
        "ai-guard-light.png" => Some(("image/png", ASSET_LOGO_LIGHT_PNG)),
        "ai-guard-dark.png" => Some(("image/png", ASSET_LOGO_DARK_PNG)),
        "favicon.svg" => Some(("image/svg+xml", ASSET_FAVICON_SVG)),
        "favicon.ico" => Some(("image/x-icon", ASSET_FAVICON_ICO)),
        "favicon-32x32.png" => Some(("image/png", ASSET_FAVICON_32_PNG)),
        "apple-touch-icon.png" => Some(("image/png", ASSET_APPLE_TOUCH_ICON_PNG)),
        _ => None,
    }
}

async fn launch_asset_get(
    State(state): State<GatewayState>,
    Path((workspace_raw, asset)): Path<(String, String)>,
) -> Response {
    if state.aifm.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if parse_workspace_id(&workspace_raw).is_none() {
        return invalid_workspace_id_response();
    }
    let Some((content_type, bytes)) = lookup_launch_asset(&asset) else {
        let mut resp = StatusCode::NOT_FOUND.into_response();
        apply_launch_security_headers(&mut resp);
        return resp;
    };
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, HeaderValue::from_static(content_type))],
        bytes,
    )
        .into_response();
    apply_launch_security_headers(&mut resp);
    resp
}

async fn launch_js_get(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
) -> Response {
    if state.aifm.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if parse_workspace_id(&workspace_raw).is_none() {
        return invalid_workspace_id_response();
    }
    let mut resp = (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/javascript; charset=utf-8"),
        )],
        LAUNCH_JS_SOURCE,
    )
        .into_response();
    apply_launch_security_headers(&mut resp);
    resp
}

async fn launch_css_get(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
) -> Response {
    if state.aifm.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if parse_workspace_id(&workspace_raw).is_none() {
        return invalid_workspace_id_response();
    }
    let mut resp = (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/css; charset=utf-8"),
        )],
        LAUNCH_CSS_SOURCE,
    )
        .into_response();
    apply_launch_security_headers(&mut resp);
    resp
}

async fn readiness_get(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    uri: Uri,
) -> Response {
    let Some(service) = state.aifm.as_ref().cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(workspace_id) = parse_workspace_id(&workspace_raw) else {
        return invalid_workspace_id_response();
    };
    if uri.query().is_some() {
        let mut resp = (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "query_not_allowed" })),
        )
            .into_response();
        apply_launch_security_headers(&mut resp);
        return resp;
    }
    let ks = Arc::clone(state.kill_switch());
    let result = tokio::task::spawn_blocking(move || {
        service.persistent_workspace_readiness_public(workspace_id, &ks)
    })
    .await;
    let mut resp = match result {
        Ok(Ok(readiness)) => (
            StatusCode::OK,
            Json(json!({
                "state": readiness.state,
                "ready": readiness.ready,
                "stage": readiness.stage,
                "expired": readiness.expired,
                "transition_active": readiness.transition_active,
            })),
        )
            .into_response(),
        Ok(Err(err)) => {
            let status = err.status_code();
            let code = match status {
                StatusCode::NOT_FOUND => "not_found",
                StatusCode::FORBIDDEN => "forbidden",
                _ => "service_unavailable",
            };
            (status, Json(json!({ "error": code }))).into_response()
        }
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "service_unavailable" })),
        )
            .into_response(),
    };
    apply_launch_security_headers(&mut resp);
    resp
}

/// Strictly workspace-scoped session cookie (`PISTE-GUARD-04`):
/// `Path=/ui-proxy/workspaces/{workspace_id}; Secure; HttpOnly; SameSite=Strict`.
/// Never transmitted to `/auth/oidc/*`, `/api/v1/human/*`, or sibling workspaces.
fn build_session_cookie_header(workspace_id: Uuid, session_token: &str) -> Option<HeaderValue> {
    let raw = format!(
        "{UI_PROXY_COOKIE_NAME}={session_token}; Path={UI_PROXY_PATH_PREFIX}/{workspace_id}; Secure; HttpOnly; SameSite=Strict; Max-Age=28800"
    );
    HeaderValue::from_str(&raw).ok()
}

/// OPUS-195: Browsers send longer-`Path` cookies first (RFC 6265bis 5.8.3), so a sibling
/// origin can plant same-name cookies ahead of the session. Bounds validation work per request.
const MAX_SESSION_COOKIE_CANDIDATES: usize = 32;

fn extract_session_cookies(headers: &HeaderMap) -> Vec<String> {
    let mut found = Vec::new();
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((name, value)) = trimmed.split_once('=')
                && name.trim() == UI_PROXY_COOKIE_NAME
            {
                let v = value.trim();
                if !v.is_empty() && v.len() <= 256 {
                    found.push(v.to_owned());
                    if found.len() == MAX_SESSION_COOKIE_CANDIDATES {
                        return found;
                    }
                }
            }
        }
    }
    found
}

fn extract_optional_data_workspace_header(
    headers: &HeaderMap,
) -> Result<Option<Uuid>, &'static str> {
    let mut vals = headers
        .get_all(crate::observability::HEADER_DATA_WORKSPACE_ID)
        .iter();
    let Some(val) = vals.next() else {
        return Ok(None);
    };
    if vals.next().is_some() {
        return Err("duplicate_data_workspace_id");
    }
    let raw = val
        .to_str()
        .map_err(|_| "invalid_data_workspace_id")?
        .trim();
    let Some(parsed) = parse_workspace_id(raw) else {
        return Err("invalid_data_workspace_id");
    };
    Ok(Some(parsed))
}

fn shared_proxy_http_client() -> Option<&'static reqwest::Client> {
    static CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            crate::tls::ensure_crypto_provider();
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
                .read_timeout(UPSTREAM_READ_TIMEOUT)
                .build()
                .ok()
        })
        .as_ref()
}

fn decode_form_component(raw: &str) -> Result<String, ()> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err(());
                }
                let hi = (bytes[i + 1] as char).to_digit(16).ok_or(())?;
                let lo = (bytes[i + 2] as char).to_digit(16).ok_or(())?;
                out.push(((hi << 4) | lo) as u8);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn parse_exchange_form_body(bytes: &[u8]) -> Result<ExchangeTicketBody, ()> {
    let raw = std::str::from_utf8(bytes).map_err(|_| ())?;
    let mut ticket: Option<String> = None;
    let mut data_workspace_id: Option<Uuid> = None;
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = pair.split_once('=').ok_or(())?;
        let key = decode_form_component(k_raw)?;
        let value = decode_form_component(v_raw)?;
        match key.as_str() {
            "ticket" => {
                if ticket.is_some() {
                    return Err(());
                }
                ticket = Some(value);
            }
            "data_workspace_id" => {
                if data_workspace_id.is_some() {
                    return Err(());
                }
                if !value.trim().is_empty() {
                    let parsed = parse_workspace_id(value.trim()).ok_or(())?;
                    data_workspace_id = Some(parsed);
                }
            }
            _ => return Err(()),
        }
    }
    let ticket = ticket.filter(|t| !t.is_empty()).ok_or(())?;
    Ok(ExchangeTicketBody {
        ticket,
        data_workspace_id,
    })
}

fn spawn_touch_workspace_activity(
    service: &Arc<crate::aifm::AifmService>,
    session: &VerifiedUiProxySessionV1,
) {
    let svc = Arc::clone(service);
    let sess = session.clone();
    tokio::task::spawn_blocking(move || {
        svc.touch_persistent_workspace_activity_now(&sess);
    });
}

async fn exchange_ticket_post(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    Extension(pending_bodies): Extension<Arc<Semaphore>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(service) = state.aifm.as_ref().cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(workspace_id) = parse_workspace_id(&workspace_raw) else {
        return invalid_workspace_id_response();
    };
    let header_dws = match extract_optional_data_workspace_header(&headers) {
        Ok(v) => v,
        Err(reason) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": reason }))).into_response();
        }
    };
    // CLDB-109: the ticket is in the body, so this read serves clients without any identity. Bound
    // how many and how long, or unfinished bodies hold every connection of the shared listener.
    let Ok(place) = pending_bodies.try_acquire() else {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": "capacity_exhausted" })),
        )
            .into_response();
    };
    let read = axum::body::to_bytes(body, MAX_EXCHANGE_BODY_BYTES);
    let Ok(read) = tokio::time::timeout(BODY_READ_TIMEOUT, read).await else {
        return (
            StatusCode::REQUEST_TIMEOUT,
            Json(json!({ "error": "request_timeout" })),
        )
            .into_response();
    };
    drop(place);
    let Ok(bytes) = read else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request" })),
        )
            .into_response();
    };
    let is_form = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| {
            raw.split(';').next().is_some_and(|mime| {
                mime.trim()
                    .eq_ignore_ascii_case("application/x-www-form-urlencoded")
            })
        });
    let req: ExchangeTicketBody = if is_form {
        match parse_exchange_form_body(&bytes) {
            Ok(parsed) => parsed,
            Err(()) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request" })),
                )
                    .into_response();
            }
        }
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(parsed) => parsed,
            Err(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request" })),
                )
                    .into_response();
            }
        }
    };
    if let (Some(body_id), Some(hdr_id)) = (req.data_workspace_id, header_dws)
        && body_id != hdr_id
    {
        return access_error_response(UiProxyAccessError::Forbidden(
            "data_workspace_scope_mismatch",
        ));
    }
    if req.data_workspace_id.is_some_and(|id| id.is_nil()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_data_workspace_id" })),
        )
            .into_response();
    }
    let expected_data_workspace_id = req.data_workspace_id.or(header_dws);
    let ks = std::sync::Arc::clone(state.kill_switch());
    let result = tokio::task::spawn_blocking(move || {
        service.exchange_persistent_workspace_ui_ticket_scoped(
            workspace_id,
            &req.ticket,
            expected_data_workspace_id,
            &ks,
        )
    })
    .await;
    let (raw_session, verified) = match result {
        Ok(Ok(ok)) => ok,
        Ok(Err(err)) => return access_error_response(err),
        Err(_) => return access_error_response(UiProxyAccessError::Unavailable("worker_failed")),
    };
    let Some(cookie) = build_session_cookie_header(workspace_id, &raw_session) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut payload = json!({
        "authenticated": true,
        "workspace_id": verified.workspace_id,
        "tenant_id": verified.tenant_id,
        "owner_principal_id": verified.owner_principal_id,
        "generation": verified.generation,
        "ui_base_path": format!("{UI_PROXY_PATH_PREFIX}/{}", verified.workspace_id),
        "expires_at": verified.expires_at,
    });
    if let Some(dws) = verified.data_workspace_id {
        payload["data_workspace_id"] = json!(dws);
    }
    if let Some(slug) = &verified.data_workspace_slug {
        payload["data_workspace_slug"] = json!(slug);
    }
    let mut resp = if is_form {
        let redirect_target = format!("{UI_PROXY_PATH_PREFIX}/{}/", verified.workspace_id);
        let Ok(location) = HeaderValue::from_str(&redirect_target) else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        (StatusCode::SEE_OTHER, [(header::LOCATION, location)]).into_response()
    } else {
        (StatusCode::OK, Json(payload)).into_response()
    };
    resp.headers_mut().insert(header::SET_COOKIE, cookie);
    resp.extensions_mut()
        .insert(crate::observability::ResponseLogMeta {
            tenant_id: Some(verified.tenant_id.to_string()),
            data_workspace_id: verified.data_workspace_id.map(|id| id.to_string()),
            actor_type: Some("user"),
            error_code: None,
        });
    apply_ui_proxy_security_headers(&mut resp);
    resp
}

async fn proxy_workspace_root(
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    request: Request,
) -> Response {
    proxy_workspace_inner(state, &workspace_raw, "", request).await
}

async fn proxy_workspace_subpath(
    State(state): State<GatewayState>,
    Path((workspace_raw, rest)): Path<(String, String)>,
    request: Request,
) -> Response {
    proxy_workspace_inner(state, &workspace_raw, &rest, request).await
}

fn signed_request_headers_v3(
    session: &VerifiedUiProxySessionV1,
    ts_unix: i64,
    method: &str,
    target: &str,
    body_bytes: &[u8],
) -> Option<Vec<(&'static str, String)>> {
    let nonce = generate_proxy_request_nonce().ok()?;
    let body_sha256 = sha256_hex_lowercase(body_bytes);
    let sig = sign_proxy_request_headers_v3(
        &session.proxy_hmac_key,
        session.tenant_id,
        &session.owner_principal_id,
        &session.owner_display_name,
        session.workspace_id,
        session.data_workspace_id,
        session.generation,
        ts_unix,
        &nonce,
        method,
        target,
        &body_sha256,
    )
    .ok()?;
    let mut out = vec![
        ("x-aiguard-tenant-id", session.tenant_id.to_string()),
        (
            "x-aiguard-owner-principal",
            session.owner_principal_id.clone(),
        ),
        (
            "x-aiguard-owner-display-name",
            session.owner_display_name.clone(),
        ),
        ("x-aiguard-workspace-id", session.workspace_id.to_string()),
        ("x-aiguard-generation", session.generation.to_string()),
        ("x-aiguard-auth-ts", ts_unix.to_string()),
        (
            HEADER_AIGUARD_AUTH_VERSION,
            AIGUARD_PROXY_AUTH_VERSION_V3.to_owned(),
        ),
        (HEADER_AIGUARD_NONCE, nonce),
        (HEADER_AIGUARD_BODY_SHA256, body_sha256),
        ("x-aiguard-auth-sig", sig),
    ];
    if let Some(dws_id) = session.data_workspace_id {
        out.push(("x-aiguard-data-workspace-id", dws_id.to_string()));
    }
    if let Some(slug) = &session.data_workspace_slug {
        out.push(("x-aiguard-data-workspace-slug", slug.clone()));
    }
    Some(out)
}

fn is_hop_by_hop_or_stripped_request_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("x-aiguard-")
        || matches!(
            lower.as_str(),
            "host"
                | "cookie"
                | "authorization"
                | "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "proxy-connection"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "sec-websocket-key"
                | "sec-websocket-version"
                | "sec-websocket-extensions"
        )
}

/// OPUS-033: allowlist of upstream response headers. Origin-wide headers
/// (`Service-Worker-Allowed`, `Clear-Site-Data`, `Access-Control-*`, `Refresh`, `Link`,
/// `Set-Cookie`, CSP/XFO…) are never relayed; `Location` must stay inside the workspace.
fn forwarded_upstream_response_header(
    name: &HeaderName,
    value: &HeaderValue,
    request_path: &str,
    workspace_prefix: &str,
) -> bool {
    match name.as_str() {
        "location" => {
            let Ok(base) = reqwest::Url::parse(&format!("https://ws.invalid{request_path}")) else {
                return false;
            };
            value
                .to_str()
                .ok()
                .and_then(|raw| base.join(raw).ok())
                .is_some_and(|u| {
                    u.origin() == base.origin() && u.path().starts_with(workspace_prefix)
                })
        }
        "content-type"
        | "content-length"
        | "content-encoding"
        | "content-language"
        | "content-disposition"
        | "content-range"
        | "accept-ranges"
        | "cache-control"
        | "etag"
        | "last-modified"
        | "expires"
        | "vary"
        | "retry-after" => true,
        _ => false,
    }
}

fn revocation_matches_session(
    record: &KillSwitchRecord,
    session: &VerifiedUiProxySessionV1,
) -> bool {
    let my_tenant = session.tenant_id.to_string();
    if let KillSwitchScope::DataWorkspace {
        tenant_id,
        data_workspace_id,
    } = &record.scope
    {
        return *tenant_id == my_tenant && session.data_workspace_id == Some(*data_workspace_id);
    }
    crate::aifm::service::kill_switch_revokes_workspace_ui(
        record,
        &my_tenant,
        &session.owner_principal_id,
        session.workspace_id,
    )
}

fn build_upstream_target_path(rest: &str, query: Option<&str>) -> String {
    let clean_rest = rest.trim_start_matches('/');
    let mut path = format!("/{clean_rest}");
    if let Some(q) = query
        && !q.is_empty()
    {
        path.push('?');
        path.push_str(q);
    }
    path
}

async fn proxy_workspace_inner(
    state: GatewayState,
    workspace_raw: &str,
    rest: &str,
    request: Request,
) -> Response {
    let Some(service) = state.aifm.as_ref().cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(workspace_id) = parse_workspace_id(workspace_raw) else {
        return invalid_workspace_id_response();
    };
    // OPUS-033: no Service Worker may be registered on the workspace UI origin.
    if request.headers().contains_key("service-worker") {
        return access_error_response(UiProxyAccessError::Forbidden("service_worker_refused"));
    }
    let candidates = extract_session_cookies(request.headers());
    if candidates.is_empty() {
        return access_error_response(UiProxyAccessError::Unauthorized("missing_session_cookie"));
    }
    // CDX-GUARD-005: Subscribe to revocation channels BEFORE validating the session so
    // zero window exists between durable check and live kill-switch/pause subscription.
    let mut ws_rev_rx = service.subscribe_workspace_ui_revocations();
    let mut ks_rx = state.kill_switch().subscribe();

    let ks = std::sync::Arc::clone(state.kill_switch());
    let svc_for_val = std::sync::Arc::clone(&service);
    let verified = match tokio::task::spawn_blocking(move || {
        let mut first_err = UiProxyAccessError::Unauthorized("missing_session_cookie");
        for (i, cookie_val) in candidates.iter().enumerate() {
            match svc_for_val.validate_persistent_workspace_ui_session(
                workspace_id,
                cookie_val,
                &ks,
            ) {
                Ok(v) => return Ok(v),
                Err(err) if i == 0 => first_err = err,
                Err(_) => {}
            }
        }
        Err(first_err)
    })
    .await
    {
        Ok(Ok(v)) => v,
        Ok(Err(err)) => return access_error_response(err),
        Err(_) => return access_error_response(UiProxyAccessError::Unavailable("worker_failed")),
    };

    // Vite emits ./assets/* links. A browser needs a directory URL to keep the workspace ID.
    if rest.is_empty()
        && !request.uri().path().ends_with('/')
        && request.method() == axum::http::Method::GET
        && !request.headers().contains_key(header::UPGRADE)
        && request
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|accept| {
                accept
                    .split(',')
                    .any(|item| item.trim().eq_ignore_ascii_case("text/html"))
            })
    {
        let mut location = format!("{UI_PROXY_PATH_PREFIX}/{workspace_id}/");
        if let Some(query) = request.uri().query() {
            location.push('?');
            location.push_str(query);
        }
        let mut response = (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, location)],
        )
            .into_response();
        apply_ui_proxy_security_headers(&mut response);
        return response;
    }

    let is_ws_upgrade = request
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        && request.headers().contains_key("sec-websocket-key");

    // The upstream and the downstream queue must observe the same end of access.
    let log_meta = crate::observability::ResponseLogMeta {
        tenant_id: Some(verified.tenant_id.to_string()),
        data_workspace_id: verified.data_workspace_id.map(|id| id.to_string()),
        actor_type: Some("user"),
        error_code: None,
    };
    let remaining = service.ui_session_remaining(verified.expires_at);
    let endpoint = verified.internal_ui_endpoint.clone();
    let activity_session = verified.clone();
    let end = lifetime::session_end(remaining, async move {
        wait_for_session_revocation(&mut ws_rev_rx, &mut ks_rx, &verified).await
    });
    let mut response = if is_ws_upgrade {
        proxy_websocket(
            &endpoint,
            rest,
            request,
            end,
            Arc::clone(&service),
            activity_session,
        )
        .await
    } else {
        proxy_http_or_sse(
            &endpoint,
            rest,
            request,
            end,
            Arc::clone(&service),
            activity_session,
        )
        .await
    };
    response.extensions_mut().insert(log_meta);
    response
}

async fn wait_for_session_revocation(
    ws_rev_rx: &mut tokio::sync::broadcast::Receiver<(Uuid, u64)>,
    ks_rx: &mut tokio::sync::broadcast::Receiver<(
        crate::guard_v1::kill_switch::KillSwitchRecord,
        Vec<String>,
    )>,
    session: &VerifiedUiProxySessionV1,
) {
    loop {
        tokio::select! {
            biased;
            rev = ws_rev_rx.recv() => {
                match rev {
                    Ok((ws_id, rev_gen))
                        if ws_id.is_nil()
                            || (ws_id == session.workspace_id && session.generation <= rev_gen) =>
                    {
                        return;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    _ => {}
                }
            }
            ks_ev = ks_rx.recv() => {
                match ks_ev {
                    Ok((record, _)) if revocation_matches_session(&record, session) => return,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    _ => {}
                }
            }
        }
    }
}

/// CLDB-109: a relayed upload may be slow as long as it moves, so only silence is bounded.
async fn read_relayed_body(body: Body) -> Result<Vec<u8>, StatusCode> {
    let mut chunks = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = tokio::time::timeout(BODY_READ_TIMEOUT, chunks.next())
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
    {
        let chunk = chunk.map_err(|_| StatusCode::BAD_REQUEST)?;
        if chunk.len() > MAX_PROXY_BODY_BYTES - bytes.len() {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn proxy_http_or_sse(
    endpoint: &str,
    rest: &str,
    request: Request,
    end: lifetime::SessionEnd,
    service: Arc<crate::aifm::AifmService>,
    activity_session: VerifiedUiProxySessionV1,
) -> Response {
    let target_path = build_upstream_target_path(rest, request.uri().query());
    let base = endpoint.trim_end_matches('/');
    let upstream_url = format!("{base}{target_path}");
    let Ok(parsed_url) = reqwest::Url::parse(&upstream_url) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if !matches!(parsed_url.scheme(), "http" | "https") {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let wire_target = match parsed_url.query() {
        Some(q) => format!("{}?{q}", parsed_url.path()),
        None => parsed_url.path().to_owned(),
    };

    let corr = crate::observability::correlation_from_request(&request);
    let method = request.method().clone();
    let req_headers = request.headers().clone();
    let request_path = request.uri().path().to_owned();
    let workspace_prefix = format!(
        "{}/",
        request_path
            .splitn(5, '/')
            .take(4)
            .collect::<Vec<_>>()
            .join("/")
    );
    let body = tokio::select! {
        biased;
        _ = end.clone() => return access_error_response(UiProxyAccessError::Forbidden("workspace_revoked")),
        body = read_relayed_body(request.into_body()) => body,
    };
    let body_bytes = match body {
        Ok(bytes) => bytes,
        Err(status) => return status.into_response(),
    };

    let Some(signed_headers) = signed_request_headers_v3(
        &activity_session,
        service.now_unix(),
        method.as_str(),
        &wire_target,
        &body_bytes,
    ) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    let Some(client) = shared_proxy_http_client() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    let Ok(req_method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    };
    let mut builder = client.request(req_method, parsed_url);
    for (name, value) in &req_headers {
        if !is_hop_by_hop_or_stripped_request_header(name.as_str())
            && !name
                .as_str()
                .eq_ignore_ascii_case(crate::observability::HEADER_REQUEST_ID)
            && !name
                .as_str()
                .eq_ignore_ascii_case(crate::observability::HEADER_TRACEPARENT)
        {
            builder = builder.header(name.as_str(), value.as_bytes());
        }
    }
    builder = corr.apply_to_reqwest(builder);
    for (k, v) in &signed_headers {
        builder = builder.header(*k, v.as_str());
    }
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    // CDX-GUARD-005: Cancel in-flight upstream HTTP/SSE dispatch immediately on revocation.
    let upstream_resp = tokio::select! {
        biased;
        _ = end.clone() => {
            return access_error_response(UiProxyAccessError::Forbidden("workspace_revoked"));
        }
        res = tokio::time::timeout(UPSTREAM_HEADER_TIMEOUT, builder.send()) => match res {
            Ok(Ok(resp)) => resp,
            Ok(Err(_)) => return StatusCode::BAD_GATEWAY.into_response(),
            Err(_) => return StatusCode::GATEWAY_TIMEOUT.into_response(),
        }
    };

    let status =
        StatusCode::from_u16(upstream_resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut resp_builder = Response::builder().status(status);
    for (name, value) in upstream_resp.headers() {
        if forwarded_upstream_response_header(name, value, &request_path, &workspace_prefix) {
            resp_builder = resp_builder.header(name, value);
        }
    }

    // Stream upstream chunks (supporting SSE `text/event-stream`) while watching Kill-Switch/Pause,
    // including during slow-client backpressure (`tx.send`).
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, std::io::Error>>(16);
    let mut upstream_stream = upstream_resp.bytes_stream();
    let upstream_end = end.clone();
    let mut last_touch_unix = service.now_unix();
    tokio::spawn(async move {
        loop {
            let chunk = tokio::select! {
                biased;
                _ = upstream_end.clone() => {
                    break;
                }
                chunk = tokio::time::timeout(UPSTREAM_READ_TIMEOUT, upstream_stream.next()) => chunk,
            };
            match chunk {
                Ok(Some(Ok(bytes))) => {
                    if !bytes.is_empty() {
                        let now = service.now_unix();
                        if now != last_touch_unix {
                            last_touch_unix = now;
                            spawn_touch_workspace_activity(&service, &activity_session);
                        }
                    }
                    let sent = tokio::select! {
                        biased;
                        _ = upstream_end.clone() => false,
                        res = tokio::time::timeout(Duration::from_secs(10), tx.send(Ok(bytes))) => {
                            matches!(res, Ok(Ok(())))
                        }
                    };
                    if !sent {
                        break;
                    }
                }
                Ok(Some(Err(err))) => {
                    let _ = tx.send(Err(std::io::Error::other(err))).await;
                    break;
                }
                Err(_) => {
                    let _ = tx
                        .send(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "upstream stream idle timeout",
                        )))
                        .await;
                    break;
                }
                Ok(None) => break,
            }
        }
    });

    let body = Body::from_stream(lifetime::buffered(rx, end));
    let mut resp = resp_builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    apply_ui_proxy_security_headers(&mut resp);
    resp
}

async fn proxy_websocket(
    endpoint: &str,
    rest: &str,
    request: Request,
    end: lifetime::SessionEnd,
    service: Arc<crate::aifm::AifmService>,
    activity_session: VerifiedUiProxySessionV1,
) -> Response {
    let Some(client_ws_key) = request
        .headers()
        .get("sec-websocket-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let subprotocol = request
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    let target_path = build_upstream_target_path(rest, request.uri().query());
    let Ok(base_url) = reqwest::Url::parse(endpoint) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Some(host) = base_url.host_str().map(str::to_owned) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Some(port) = base_url.port_or_known_default() else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let host_header = format!("{host}:{port}");
    if host_header
        .chars()
        .any(|c| c == '\r' || c == '\n' || c.is_control() || c.is_whitespace())
        || target_path
            .chars()
            .any(|c| c == '\r' || c == '\n' || c.is_control() || c.is_whitespace())
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Ok(validated_uri) = axum::http::Uri::builder()
        .scheme("http")
        .authority(host_header.as_str())
        .path_and_query(target_path.as_str())
        .build()
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Some(safe_path_and_query) = validated_uri.path_and_query().map(|pq| pq.as_str()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Some(signed_headers) = signed_request_headers_v3(
        &activity_session,
        service.now_unix(),
        "GET",
        safe_path_and_query,
        b"",
    ) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };

    // CDX-GUARD-005: Cancel upstream TCP connect & WS handshake immediately on revocation.
    let tcp = tokio::select! {
        biased;
        _ = end.clone() => {
            return access_error_response(UiProxyAccessError::Forbidden("workspace_revoked"));
        }
        res = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port))) => {
            match res {
                Ok(Ok(stream)) => stream,
                _ => return StatusCode::BAD_GATEWAY.into_response(),
            }
        }
    };

    let corr = crate::observability::correlation_from_request(&request);
    let mut ws_upstream_headers = signed_headers;
    ws_upstream_headers.push((
        crate::observability::HEADER_REQUEST_ID,
        corr.request_id.clone(),
    ));
    ws_upstream_headers.push((
        crate::observability::HEADER_TRACEPARENT,
        corr.traceparent_value(),
    ));

    let (mut upstream_ws, negotiated_proto) = tokio::select! {
        biased;
        _ = end.clone() => {
            return access_error_response(UiProxyAccessError::Forbidden("workspace_revoked"));
        }
        res = tokio::time::timeout(
            UPSTREAM_CONNECT_TIMEOUT,
            connect_upstream_websocket(
                tcp,
                &host_header,
                &target_path,
                subprotocol.as_deref(),
                &ws_upstream_headers,
            ),
        ) => match res {
            Ok(Ok(pair)) => pair,
            _ => return StatusCode::BAD_GATEWAY.into_response(),
        }
    };

    let accept_key = derive_ws_accept_key(client_ws_key.as_bytes());

    let on_upgrade = hyper::upgrade::on(request);
    tokio::spawn(async move {
        let upgraded = tokio::select! {
            biased;
            _ = end.clone() => {
                let _ = upstream_ws.close(None).await;
                return;
            }
            res = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, on_upgrade) => match res {
                Ok(Ok(u)) => u,
                _ => {
                    let _ = upstream_ws.close(None).await;
                    return;
                }
            }
        };
        let mut client_ws =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, None).await;
        let close_revoked = WsMessage::Close(Some(CloseFrame {
            code: CloseCode::Policy,
            reason: "workspace_revoked".into(),
        }));
        let mut last_touch_unix = service.now_unix();
        loop {
            tokio::select! {
                biased;
                _ = end.clone() => {
                    let _ = tokio::time::timeout(Duration::from_secs(2), client_ws.send(close_revoked.clone())).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), upstream_ws.send(close_revoked.clone())).await;
                    break;
                }
                msg = client_ws.next() => {
                    match msg {
                        Some(Ok(m)) => {
                            let is_close = matches!(m, WsMessage::Close(_));
                            let is_activity = matches!(m, WsMessage::Text(_) | WsMessage::Binary(_));
                            if is_activity {
                                let now = service.now_unix();
                                if now != last_touch_unix {
                                    last_touch_unix = now;
                                    service.touch_persistent_workspace_activity_now(&activity_session);
                                }
                            }
                            let ok = tokio::select! {
                                biased;
                                _ = end.clone() => {
                                    let _ = tokio::time::timeout(Duration::from_secs(2), client_ws.send(close_revoked.clone())).await;
                                    let _ = tokio::time::timeout(Duration::from_secs(2), upstream_ws.send(close_revoked.clone())).await;
                                    false
                                }
                                res = tokio::time::timeout(Duration::from_secs(10), upstream_ws.send(m)) => {
                                    matches!(res, Ok(Ok(())))
                                }
                            };
                            if !ok || is_close {
                                break;
                            }
                        }
                        Some(Err(_)) | None => {
                            let _ = upstream_ws.close(None).await;
                            break;
                        }
                    }
                }
                msg = upstream_ws.next() => {
                    match msg {
                        Some(Ok(m)) => {
                            let is_close = matches!(m, WsMessage::Close(_));
                            let is_activity = matches!(m, WsMessage::Text(_) | WsMessage::Binary(_));
                            if is_activity {
                                let now = service.now_unix();
                                if now != last_touch_unix {
                                    last_touch_unix = now;
                                    service.touch_persistent_workspace_activity_now(&activity_session);
                                }
                            }
                            let ok = tokio::select! {
                                biased;
                                _ = end.clone() => {
                                    let _ = tokio::time::timeout(Duration::from_secs(2), client_ws.send(close_revoked.clone())).await;
                                    let _ = tokio::time::timeout(Duration::from_secs(2), upstream_ws.send(close_revoked.clone())).await;
                                    false
                                }
                                res = tokio::time::timeout(Duration::from_secs(10), client_ws.send(m)) => {
                                    matches!(res, Ok(Ok(())))
                                }
                            };
                            if !ok || is_close {
                                break;
                            }
                        }
                        Some(Err(_)) | None => {
                            let _ = client_ws.close(None).await;
                            break;
                        }
                    }
                }
            }
        }
    });

    let mut resp_builder = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header("sec-websocket-accept", accept_key);
    if let Some(proto) = negotiated_proto {
        resp_builder = resp_builder.header("sec-websocket-protocol", proto);
    }
    resp_builder
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod opus_034_tests {
    use super::*;

    #[test]
    fn opus_034_guardport_owner_and_control_plane_revocations_end_the_ui_session() {
        let tenant = Uuid::new_v4();
        let workspace_id = Uuid::new_v4();
        let data_workspace_id = Uuid::new_v4();
        let session = VerifiedUiProxySessionV1 {
            session_id: Uuid::new_v4(),
            workspace_id,
            installation_id: Uuid::new_v4(),
            tenant_id: tenant,
            owner_principal_id: "alice@entreprise-a".into(),
            owner_display_name: "Alice Martin".into(),
            generation: 2,
            internal_ui_endpoint: "http://127.0.0.1:9".into(),
            proxy_hmac_key: vec![7; 32],
            expires_at: i64::MAX,
            data_workspace_id: Some(data_workspace_id),
            data_workspace_slug: None,
        };
        let matches = |scope: KillSwitchScope| {
            let record = KillSwitchRecord {
                revocation_id: "rev-opus-034".into(),
                scope,
                reason: "account_compromised".into(),
                actor_id: "security-admin".into(),
                revoked_at_ms: 1,
            };
            revocation_matches_session(&record, &session)
        };
        let subject = |tenant_id: Uuid, kind: &str, key: &str| KillSwitchScope::Subject {
            tenant_id: tenant_id.to_string(),
            subject_kind: kind.into(),
            subject_key: key.into(),
        };

        assert!(matches(subject(
            tenant,
            "principal",
            "principal:alice@entreprise-a"
        )));
        assert!(matches(subject(
            tenant,
            "control_plane",
            "control_plane:emergency-stop"
        )));

        assert!(!matches(subject(
            tenant,
            "principal",
            "principal:bob@entreprise-a"
        )));
        assert!(!matches(subject(
            Uuid::new_v4(),
            "principal",
            "principal:alice@entreprise-a"
        )));
        assert!(!matches(subject(
            Uuid::new_v4(),
            "control_plane",
            "control_plane:emergency-stop"
        )));
        assert!(!matches(KillSwitchScope::ProjectSubject {
            tenant_id: tenant.to_string(),
            project_id: "project-a".into(),
            subject_kind: "principal".into(),
            subject_key: "principal:alice@entreprise-a".into(),
        }));
        assert!(matches(KillSwitchScope::Tenant {
            tenant_id: tenant.to_string(),
        }));
        assert!(matches(KillSwitchScope::Mission {
            tenant_id: tenant.to_string(),
            mission_id: workspace_id,
        }));
        assert!(matches(KillSwitchScope::WorkerEgress {
            tenant_id: tenant.to_string(),
            session_id: workspace_id.to_string(),
            worker_id: String::new(),
        }));
        assert!(matches(KillSwitchScope::DataWorkspace {
            tenant_id: tenant.to_string(),
            data_workspace_id,
        }));
        assert!(!matches(KillSwitchScope::DataWorkspace {
            tenant_id: tenant.to_string(),
            data_workspace_id: Uuid::new_v4(),
        }));
    }
}

#[cfg(test)]
mod opus_111_tests {
    use super::*;

    fn directive<'a>(csp: &'a str, name: &str) -> &'a str {
        csp.split(';')
            .map(str::trim)
            .find_map(|item| item.strip_prefix(name)?.strip_prefix(' '))
            .unwrap_or_else(|| panic!("directive {name} absente de {csp}"))
    }

    /// The proxy replaces the `unleash-web` CSP (`STRICT_CSP`), so it must not be weaker.
    #[test]
    fn opus_111_ui_proxy_csp_is_not_weaker_than_unleash_web() {
        let mut response = StatusCode::OK.into_response();
        apply_ui_proxy_security_headers(&mut response);
        let csp = response
            .headers()
            .get("content-security-policy")
            .and_then(|value| value.to_str().ok())
            .expect("CSP du proxy UI");

        assert_eq!(directive(csp, "connect-src"), "'self'");
        assert_eq!(
            directive(csp, "style-src"),
            "'self' 'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o='"
        );
        assert!(!csp.contains("unsafe-inline"));
        assert_eq!(directive(csp, "img-src"), "'self' data:");
        assert_eq!(directive(csp, "font-src"), "'self'");
        assert_eq!(directive(csp, "script-src"), "'self'");
        assert_eq!(directive(csp, "frame-ancestors"), "'none'");
        assert_eq!(
            response
                .headers()
                .get(header::STRICT_TRANSPORT_SECURITY)
                .unwrap(),
            "max-age=31536000; includeSubDomains"
        );
    }
}

#[cfg(test)]
mod m309v2_t1_tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn t1_launch_security_headers_enforce_hsts_and_strict_csp() {
        let mut resp = StatusCode::OK.into_response();
        apply_launch_security_headers(&mut resp);
        assert_eq!(
            resp.headers()
                .get(header::STRICT_TRANSPORT_SECURITY)
                .unwrap(),
            "max-age=31536000; includeSubDomains"
        );
        assert_eq!(
            resp.headers().get("content-security-policy").unwrap(),
            UI_PROXY_LAUNCH_CSP
        );
        assert_eq!(resp.headers().get("x-frame-options").unwrap(), "DENY");
        assert_eq!(
            resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(
            resp.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
    }

    #[test]
    fn t1_aui_3551_3552_official_v3_assets_match_front_public_byte_for_byte() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let pairs = [
            (
                "ai-guard-light.webp",
                "front/public/logos/ai-guard-light.webp",
                "image/webp",
            ),
            (
                "ai-guard-dark.webp",
                "front/public/logos/ai-guard-dark.webp",
                "image/webp",
            ),
            (
                "ai-guard-light.png",
                "front/public/logos/ai-guard-light.png",
                "image/png",
            ),
            (
                "ai-guard-dark.png",
                "front/public/logos/ai-guard-dark.png",
                "image/png",
            ),
            ("favicon.svg", "front/public/favicon.svg", "image/svg+xml"),
            ("favicon.ico", "front/public/favicon.ico", "image/x-icon"),
            (
                "favicon-32x32.png",
                "front/public/favicon-32x32.png",
                "image/png",
            ),
            (
                "apple-touch-icon.png",
                "front/public/apple-touch-icon.png",
                "image/png",
            ),
        ];
        for (asset_name, public_rel, expected_ct) in pairs {
            let (ct, embedded) = lookup_launch_asset(asset_name)
                .unwrap_or_else(|| panic!("missing launch asset {asset_name}"));
            assert_eq!(ct, expected_ct);
            let public_bytes = std::fs::read(root.join(public_rel))
                .unwrap_or_else(|e| panic!("read {public_rel}: {e}"));
            assert_eq!(
                Sha256::digest(embedded),
                Sha256::digest(&public_bytes),
                "{asset_name} must match {public_rel} byte-for-byte"
            );
        }
        assert!(lookup_launch_asset("../favicon.svg").is_none());
        assert!(lookup_launch_asset("unknown.png").is_none());
    }

    #[test]
    fn t1_aui_3553_3559_lang_theme_and_query_parsing() {
        assert_eq!(parse_allowed_launch_query(None), Ok(None));
        assert_eq!(parse_allowed_launch_query(Some("lang=fr")), Ok(Some("fr")));
        assert_eq!(parse_allowed_launch_query(Some("lang=en")), Ok(Some("en")));
        assert!(parse_allowed_launch_query(Some("ticket=secret")).is_err());
        assert!(parse_allowed_launch_query(Some("lang=en&ticket=secret")).is_err());
        assert!(parse_allowed_launch_query(Some("lang=de")).is_err());

        let mut hdrs = HeaderMap::new();
        assert_eq!(extract_ovpt_theme(&hdrs), "light");
        assert_eq!(extract_ovpt_lang(&hdrs, None), "fr");

        hdrs.insert(
            header::COOKIE,
            HeaderValue::from_static("ovpt_theme=system; ovpt_lang=en"),
        );
        assert_eq!(extract_ovpt_theme(&hdrs), "system");
        assert_eq!(extract_ovpt_lang(&hdrs, None), "en");
        assert_eq!(extract_ovpt_lang(&hdrs, Some("fr")), "fr");

        let mut accept_en = HeaderMap::new();
        accept_en.insert(
            header::ACCEPT_LANGUAGE,
            HeaderValue::from_static("en-US,en;q=0.9,fr;q=0.5"),
        );
        assert_eq!(extract_ovpt_lang(&accept_en, None), "en");

        let mut accept_fr = HeaderMap::new();
        accept_fr.insert(
            header::ACCEPT_LANGUAGE,
            HeaderValue::from_static("en;q=0.4,fr-FR;q=0.9"),
        );
        assert_eq!(extract_ovpt_lang(&accept_fr, None), "fr");
    }

    #[test]
    fn m338_aig_c010_ovpt_locale_cookie_takes_priority_over_legacy_ovpt_lang() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "ovpt_lang=fr; ovpt_locale=en".parse().unwrap(),
        );
        assert_eq!(extract_ovpt_lang(&headers, None), "en");

        let mut locale_only = HeaderMap::new();
        locale_only.insert(header::COOKIE, "ovpt_locale=fr-FR".parse().unwrap());
        assert_eq!(extract_ovpt_lang(&locale_only, None), "fr");
    }

    #[test]
    fn t1_render_launch_html_satisfies_all_13_ux_and_a11y_contracts() {
        let ws = Uuid::new_v4();
        let html_fr_sys = render_launch_html(ws, "system", "fr", "https://ai-guard.test");
        let html_en_dark = render_launch_html(ws, "dark", "en", "https://ai-guard.test");

        // AUI-3551 & AUI-3552: official v3 logos + favicons + OVPT title, zero launch-badge-dot.
        assert!(!html_fr_sys.contains("launch-badge-dot"));
        assert!(
            html_fr_sys.contains("<title>OVPT · AI-Guard — Ouverture de l’espace Unleash</title>")
        );
        assert!(
            html_en_dark.contains("<title>OVPT · AI-Guard — Opening Unleash Workspace</title>")
        );
        for asset in [
            "ai-guard-light.webp",
            "ai-guard-dark.webp",
            "ai-guard-light.png",
            "ai-guard-dark.png",
            "favicon.svg",
            "favicon.ico",
            "favicon-32x32.png",
            "apple-touch-icon.png",
        ] {
            assert!(
                html_fr_sys.contains(&format!("/ui-proxy/workspaces/{ws}/_auth/assets/{asset}")),
                "launch HTML missing official v3 asset {asset}"
            );
        }

        // AUI-3553: lang="fr" vs lang="en" and localized labels.
        assert!(html_fr_sys.contains("<html lang=\"fr\" data-theme-preference=\"system\">"));
        assert!(
            html_en_dark
                .contains("<html lang=\"en\" data-theme=\"dark\" data-theme-preference=\"dark\">")
        );
        assert!(html_en_dark.contains("Opening your Unleash workspace"));
        assert!(html_en_dark.contains("Back to AI-Guard"));
        assert!(html_en_dark.contains("JavaScript is required to open this workspace"));

        // AUI-3559: system theme does NOT force data-theme="light" and declares color-scheme light dark.
        assert!(!html_fr_sys.contains("data-theme=\"light\""));
        assert!(html_fr_sys.contains("<meta name=\"color-scheme\" content=\"light dark\">"));

        // AUI-3554: no "Handoff same-origin" or raw launch-meta on primary surface; details collapsed.
        assert!(!html_fr_sys.contains("Handoff same-origin"));
        assert!(!html_fr_sys.contains("class=\"launch-meta\""));
        assert!(html_fr_sys.contains("<details class=\"launch-details\">"));
        assert!(html_fr_sys.contains("id=\"launch-workspace-context\""));

        // AUI-3556 & AUI-3576: starts at neutral checking stage, wake steps hidden, aria-current + sr-only state.
        assert!(html_fr_sys.contains("data-stage=\"checking\""));
        assert!(
            html_fr_sys
                .contains("data-step=\"checking\" data-status=\"active\" aria-current=\"step\"")
        );
        assert!(html_fr_sys.contains("data-step=\"pod_starting\" data-status=\"pending\" hidden"));
        assert!(
            html_fr_sys.contains("data-step=\"workspace_mounting\" data-status=\"pending\" hidden")
        );
        assert!(html_fr_sys.contains("data-step=\"ui_booting\" data-status=\"pending\" hidden"));
        assert!(html_fr_sys.contains("class=\"sr-only launch-step-state\""));
        assert!(!html_fr_sys.contains("<ol class=\"launch-steps\" aria-live"));

        // AUI-3577: noscript fallback present, card does NOT start with js-active.
        assert!(html_fr_sys.contains("<noscript>"));
        assert!(html_fr_sys.contains("class=\"launch-noscript\""));
        assert!(!html_fr_sys.contains("js-active"));

        // CSS contracts: AUI-3555 (error never width:100%), AUI-3557 (--ovpt-border-control),
        // AUI-3558 (min-height: 44px), AUI-3559 (prefers-color-scheme: dark), AUI-3577 (js-active spinner).
        assert!(LAUNCH_CSS_SOURCE.contains("--ovpt-border-control: #64748B;"));
        assert!(LAUNCH_CSS_SOURCE.contains("--ovpt-border-control: #6B7E96;"));
        assert!(LAUNCH_CSS_SOURCE.contains("border-color: var(--ovpt-border-control);"));
        assert!(LAUNCH_CSS_SOURCE.contains("min-height: 44px;"));
        assert!(LAUNCH_CSS_SOURCE.contains("padding: 10px 16px;"));
        assert!(LAUNCH_CSS_SOURCE.contains("@media (prefers-color-scheme: dark)"));
        assert!(LAUNCH_CSS_SOURCE.contains(".launch-card.js-active .launch-spinner"));
        assert!(LAUNCH_CSS_SOURCE.contains("data-error-stage=\"checking\""));
        assert!(!LAUNCH_CSS_SOURCE.contains("launch-badge-dot"));

        // JS contracts: AUI-3560 (AbortController + global deadline on fetch & text), AUI-3561 (KILLED distinct).
        assert!(LAUNCH_JS_SOURCE.contains("AbortController"));
        assert!(LAUNCH_JS_SOURCE.contains("resp.text()"));
        assert!(LAUNCH_JS_SOURCE.contains("createGlobalDeadline"));
        assert!(LAUNCH_JS_SOURCE.contains("data-error-stage"));
        assert!(LAUNCH_JS_SOURCE.contains("aria-current"));
        assert!(LAUNCH_JS_SOURCE.contains("errKilledTitle"));
        assert!(LAUNCH_JS_SOURCE.contains("errPausedTitle"));
        assert!(LAUNCH_JS_SOURCE.contains("errIncidentTitle"));
    }
}

#[cfg(test)]
#[path = "cldb_063_tests.rs"]
mod cldb_063_tests;

#[cfg(test)]
#[path = "cldb_109_tests.rs"]
mod cldb_109_tests;

#[cfg(test)]
#[path = "cldb_182_tests.rs"]
mod cldb_182_tests;

#[cfg(test)]
mod cldut_053_tests;
