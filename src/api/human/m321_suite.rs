//! M321 Phase 1 — Backend API routes for AI-Guard (`LEV-04`, `LEV-09`, `LEV-18`, `LEV-21`):
//! - `POST /api/v1/human/auth/step-up` — Server-verified MFA step-up grant (15 min TTL, bound to proof+context)
//! - `POST /api/v1/human/approvals/batch-decide` — Audited batch decision (max 50 items, mandatory reason, optional TTL)
//! - `GET  /api/v1/human/suite/pending-summary` — Canonical `SuitePendingSummary` (RBAC + personal-mode strict)
//! - `GET  /api/v1/human/suite/approvals-feed` — Allowlisted same-lane BFF aggregator (timeout <= 1500 ms, anti-SSRF)
//! - `POST /api/v1/human/policies/models/toggle` — Inline model allowlist toggle with hash-chained audit
//! - `GET  /api/v1/human/me/requests-and-blocks` — Strictly caller-scoped Personal blocks & unlock requests
//! - `POST /api/v1/human/me/egress-request` — 1-click audited Personal unlock request
//! - `POST /api/v1/human/emergency/contain` — Atomic kill-switch (workspace+sessions+egress), MFA Step-Up mandatory (428)
//! - `POST /api/v1/human/suite/provision-workspace` — Idempotent federated workspace provisioning + consolidated receipt
//! - `GET  /api/v1/human/suite/idp-mapping-preview` — Effective IdP group -> Suite role/capabilities preview
//! - `POST /api/v1/human/suite/emergency-revoke` — Multi-app emergency revocation, Admin + MFA Step-Up (428) + confirm_subject
//! - `GET  /api/v1/human/admin/usage/export` — Standardized M321 JSON/CSV usage export (`?period=&from_ts=&to_ts=&ws=&trace=&format=`)

use super::*;
use crate::audit::human::{
    enterprise_governance::{
        DEFAULT_ENTERPRISE_MODEL_ID, EnterpriseWorkspacePolicyV1, has_enterprise_governance_write,
    },
    guard_telemetry::HumanEgressAttemptsQueryV1,
    m321_suite::{
        M321_BATCH_APPROVAL_KIND, M321_EGRESS_TEMP_GRANT_KIND, M321_EMERGENCY_CONTAIN_KIND,
        M321_MFA_STEP_UP_KIND, M321_PERSONAL_EGRESS_REQUEST_KIND, M321_SUITE_EMERGENCY_REVOKE_KIND,
        M321_SUITE_PROVISION_WORKSPACE_KIND, M321_SUITE_SKILLS_SYNC_KIND, M321WriteAuth,
        PersonalBlockItemV1, PersonalUnlockRequestItemV1, StoredProvisionedWorkspaceReceiptV1,
    },
};
use crate::guard_v1::{
    kill_switch::{KillSwitchRecord, KillSwitchScope},
    wire::{check_no_sensitive_text, is_forbidden_bidi_char},
};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::net::IpAddr;
use uuid::Uuid;

pub(crate) const M321_MFA_STEP_UP_ROUTE: &str = "/human/auth/step-up";
pub(crate) const M321_APPROVALS_BATCH_DECIDE_ROUTE: &str = "/human/approvals/batch-decide";
pub(crate) const M321_SUITE_PENDING_SUMMARY_ROUTE: &str = "/human/suite/pending-summary";
pub(crate) const M321_SUITE_APPROVALS_FEED_ROUTE: &str = "/human/suite/approvals-feed";
pub(crate) const M321_POLICIES_MODELS_TOGGLE_ROUTE: &str = "/human/policies/models/toggle";
pub(crate) const M321_ME_REQUESTS_AND_BLOCKS_ROUTE: &str = "/human/me/requests-and-blocks";
pub(crate) const M321_ME_EGRESS_REQUEST_ROUTE: &str = "/human/me/egress-request";
pub(crate) const M321_EMERGENCY_CONTAIN_ROUTE: &str = "/human/emergency/contain";
pub(crate) const M321_SUITE_PROVISION_WORKSPACE_ROUTE: &str = "/human/suite/provision-workspace";
pub(crate) const M321_SUITE_IDP_MAPPING_PREVIEW_ROUTE: &str = "/human/suite/idp-mapping-preview";
pub(crate) const M321_SUITE_EMERGENCY_REVOKE_ROUTE: &str = "/human/suite/emergency-revoke";
pub(crate) const M321_SUITE_SKILLS_SYNC_ROUTE: &str = "/human/suite/skills/sync";
pub(crate) const M321_ADMIN_USAGE_EXPORT_ROUTE: &str = "/human/admin/usage/export";

pub(crate) const M321_STEP_UP_HEADER: &str = "x-aiguard-step-up";
pub(crate) const M321_CORRELATION_HEADER: &str = "x-ovpt-correlation-id";
pub(crate) const M321_SUITE_BRIDGE_TOKEN_HEADER: &str = "x-ovpt-suite-bridge-token";
pub(crate) const M321_SUITE_ACTOR_SUB_HEADER: &str = "x-ovpt-actor-sub";
pub(crate) const M321_MFA_FRESHNESS_SECS: i64 = 900; // 15 minutes
pub(crate) const M321_BODY_MAX_BYTES: usize = 32 * 1024;
const MAX_BATCH_DECIDE_ITEMS: usize = 50;
const SUITE_PEER_TIMEOUT_MS: u64 = 1400;
const SUITE_PEER_MAX_BODY_BYTES: usize = 128 * 1024;

pub(in crate::api) fn is_m321_suite_template(template: &str) -> bool {
    matches!(
        template.strip_prefix(super::super::API_PREFIX),
        Some(
            M321_MFA_STEP_UP_ROUTE
                | M321_APPROVALS_BATCH_DECIDE_ROUTE
                | M321_SUITE_PENDING_SUMMARY_ROUTE
                | M321_SUITE_APPROVALS_FEED_ROUTE
                | M321_POLICIES_MODELS_TOGGLE_ROUTE
                | M321_ME_REQUESTS_AND_BLOCKS_ROUTE
                | M321_ME_EGRESS_REQUEST_ROUTE
                | M321_EMERGENCY_CONTAIN_ROUTE
                | M321_SUITE_PROVISION_WORKSPACE_ROUTE
                | M321_SUITE_IDP_MAPPING_PREVIEW_ROUTE
                | M321_SUITE_EMERGENCY_REVOKE_ROUTE
                | M321_SUITE_SKILLS_SYNC_ROUTE
                | M321_ADMIN_USAGE_EXPORT_ROUTE
        )
    )
}

pub(in crate::api) fn routes() -> Router<GatewayState> {
    Router::new()
        .route(
            M321_MFA_STEP_UP_ROUTE,
            post(mfa_step_up).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            M321_APPROVALS_BATCH_DECIDE_ROUTE,
            post(approvals_batch_decide)
                .layer(axum::extract::DefaultBodyLimit::max(M321_BODY_MAX_BYTES)),
        )
        .route(M321_SUITE_PENDING_SUMMARY_ROUTE, get(suite_pending_summary))
        .route(M321_SUITE_APPROVALS_FEED_ROUTE, get(suite_approvals_feed))
        .route(
            M321_POLICIES_MODELS_TOGGLE_ROUTE,
            post(policies_models_toggle).layer(axum::extract::DefaultBodyLimit::max(8192)),
        )
        .route(
            M321_ME_REQUESTS_AND_BLOCKS_ROUTE,
            get(me_requests_and_blocks),
        )
        .route(
            M321_ME_EGRESS_REQUEST_ROUTE,
            post(me_create_egress_request).layer(axum::extract::DefaultBodyLimit::max(8192)),
        )
        .route(
            M321_EMERGENCY_CONTAIN_ROUTE,
            post(emergency_contain).layer(axum::extract::DefaultBodyLimit::max(8192)),
        )
        .route(
            M321_SUITE_PROVISION_WORKSPACE_ROUTE,
            post(suite_provision_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(M321_BODY_MAX_BYTES)),
        )
        .route(
            M321_SUITE_IDP_MAPPING_PREVIEW_ROUTE,
            get(suite_idp_mapping_preview),
        )
        .route(
            M321_SUITE_EMERGENCY_REVOKE_ROUTE,
            post(suite_emergency_revoke).layer(axum::extract::DefaultBodyLimit::max(8192)),
        )
        .route(
            M321_SUITE_SKILLS_SYNC_ROUTE,
            post(suite_skills_sync)
                .layer(axum::extract::DefaultBodyLimit::max(M321_BODY_MAX_BYTES)),
        )
        .route(M321_ADMIN_USAGE_EXPORT_ROUTE, get(admin_usage_export))
}

pub(in crate::api) fn invalid_m321_request() -> (StatusCode, Json<Value>) {
    failure(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "Check the request fields and constraints, then try again.",
        "retry",
    )
}

fn mfa_step_up_required() -> (StatusCode, Json<Value>) {
    (
        StatusCode::PRECONDITION_REQUIRED,
        Json(json!({
            "error": "mfa_step_up_required",
            "code": "mfa_step_up_required",
            "message": "Fresh MFA step-up authentication (<= 15 min) is required before executing this sensitive action.",
            "step_up_url": "/auth/oidc/start?prompt=login&max_age=0&acr_values=urn%3Aovpt%3Aacr%3Amfa",
            "expires_in_secs": 0
        })),
    )
}

fn canonical_principal_id(principal: &PrincipalRefV1) -> ApiResult<String> {
    match principal {
        PrincipalRefV1::HumanLocal {
            installation_id,
            account_id,
        } => Ok(format!("local:{installation_id}:{account_id}")),
        PrincipalRefV1::HumanOidc { issuer, subject } => {
            let issuer_hash = hex::encode(&Sha256::digest(issuer.as_bytes())[..16]);
            let subject_hash = hex::encode(&Sha256::digest(subject.as_bytes())[..16]);
            Ok(format!("oidc:{issuer_hash}:{subject_hash}"))
        }
        PrincipalRefV1::LegacyControl { .. } | PrincipalRefV1::TrustedControl { .. } => {
            Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Human dashboard routes require a nominative human identity.",
                "review_permissions",
            ))
        }
    }
}

fn correlation_id_from_headers(headers: &HeaderMap) -> String {
    headers
        .get(M321_CORRELATION_HEADER)
        .or_else(|| headers.get("x-request-id"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
        })
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}

fn validate_safe_text(
    raw: &str,
    min_len: usize,
    max_len: usize,
    redactor: &Redactor,
) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if trimmed.len() < min_len
        || trimmed.len() > max_len
        || trimmed
            .chars()
            .any(|c| c.is_control() || is_forbidden_bidi_char(c))
        || check_no_sensitive_text(trimmed, redactor).is_err()
    {
        return Err(invalid_m321_request());
    }
    Ok(trimmed.to_owned())
}

fn valid_slug(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && (bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit())
        && !raw.contains("--")
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn valid_model_id_token(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed != "*"
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':' | b'/'))
}

fn verify_fresh_mfa_step_up(
    state: &GatewayState,
    proof: &VerifiedHuman,
    context_id: &str,
    principal_key: &str,
    headers: &HeaderMap,
) -> ApiResult<i64> {
    let now = Utc::now().timestamp();
    // 1. Verified fresh OIDC MFA JWT claim (`amr`/`acr` + `auth_time` within 15 min)
    if let HumanProofSource::Oidc(oidc_proof) = &proof.source
        && let Some(mfa_at) = oidc_proof.mfa_verified_at
        && mfa_at <= now + 60
        && now.saturating_sub(mfa_at) <= M321_MFA_FRESHNESS_SECS
    {
        return Ok(mfa_at);
    }
    // 2. Server-issued step-up token bound strictly to (proof.digest, context_id, principal_key)
    if let Some(raw_token) = headers
        .get(M321_STEP_UP_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.len() <= 128)
        && let Some(verified_at) =
            state
                .human
                .verify_mfa_step_up(raw_token, &proof.digest, context_id, principal_key)
    {
        return Ok(verified_at);
    }
    Err(mfa_step_up_required())
}

// ============================================================================
// Anti-SSRF & Same-Lane Peer Allowlist Validator (M321 Contract Section 0)
// ============================================================================

fn is_forbidden_v4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_unspecified()
        || v4.is_link_local() // blocks 169.254.169.254 and entire 169.254.0.0/16
        || v4.is_multicast()
        || v4.is_broadcast()
        || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64) // CGNAT/cloud metadata 100.64.0.0/10
}

fn is_forbidden_metadata_or_unroutable_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => {
            v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || v6.segments()[0] == 0xfd00 && v6.segments()[1] == 0x0ec2 // AWS IPv6 IMDS fd00:ec2::254
                || v6.to_ipv4_mapped().is_some_and(is_forbidden_v4) // IPv4-mapped IPv6 e.g. ::ffff:169.254.169.254
        }
    }
}

fn configured_suite_bridge_token() -> Option<String> {
    std::env::var("OVPT_SUITE_BRIDGE_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Constant-time, fail-closed verification of `X-OVPT-Suite-Bridge-Token` (Addendum §9.1).
/// - Returns `Ok(None)` when the header is absent (caller falls back to human session auth).
/// - Returns `Err(401)` when the header is present but `OVPT_SUITE_BRIDGE_TOKEN` is unset/empty or mismatches.
/// - Returns `Ok(Some(actor_sub))` when verified.
fn verify_suite_bridge_token(
    headers: &HeaderMap,
    redactor: &Redactor,
) -> ApiResult<Option<String>> {
    let Some(raw_provided) = headers.get(M321_SUITE_BRIDGE_TOKEN_HEADER) else {
        return Ok(None);
    };
    let provided = raw_provided
        .to_str()
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(|| {
            failure(
                StatusCode::UNAUTHORIZED,
                "invalid_bridge_token",
                "Invalid suite bridge authentication token.",
                "reauthenticate",
            )
        })?;
    let Some(expected) = configured_suite_bridge_token() else {
        return Err(failure(
            StatusCode::UNAUTHORIZED,
            "bridge_token_not_configured",
            "Suite bridge token authentication is not configured on this gateway.",
            "reauthenticate",
        ));
    };
    if !crate::audit::constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
        return Err(failure(
            StatusCode::UNAUTHORIZED,
            "invalid_bridge_token",
            "Invalid suite bridge authentication token.",
            "reauthenticate",
        ));
    }
    let actor_sub = headers
        .get(M321_SUITE_ACTOR_SUB_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| validate_safe_text(s, 1, 256, redactor).ok())
        .unwrap_or_else(|| "suite-bridge".to_owned());
    Ok(Some(actor_sub))
}

/// Strictly validates a configured backend peer URL against anti-SSRF rules, lane isolation,
/// public demo Ops-Console exclusion, and explicit server allowlist.
pub fn validate_suite_peer_url(
    raw_url: &str,
    app_id: &str,
    lane: &str,
    is_public_demo: bool,
    allowlist: &[String],
) -> Result<reqwest::Url, &'static str> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || is_forbidden_bidi_char(c))
    {
        return Err("invalid_peer_url");
    }
    if app_id == "ops-console" && is_public_demo {
        return Err("ops_console_forbidden_in_demo");
    }
    if lane == "standalone" && !matches!(app_id, "dam" | "scribe") {
        return Err("app_forbidden_in_standalone");
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "invalid_peer_url")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("forbidden_scheme");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("userinfo_forbidden");
    }
    if parsed.fragment().is_some() {
        return Err("fragment_forbidden");
    }
    let host = parsed
        .host_str()
        .ok_or("missing_host")?
        .to_ascii_lowercase();
    let host_unbracketed = host.trim_matches(['[', ']']);

    // Unconditionally block metadata IPs (169.254.169.254, fe80::, fd00:ec2::254, 0.0.0.0, etc.)
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>()
        && is_forbidden_metadata_or_unroutable_ip(ip)
    {
        return Err("ssrf_metadata_or_unroutable_ip");
    }

    // Airgap lane isolation: NEVER allow cloud/demo origins
    if lane == "airgap" && (host.contains(".cloud.") || host.contains(".demo.")) {
        return Err("airgap_cross_lane_forbidden");
    }

    // Fail-closed server allowlist check (host or full origin match)
    if allowlist.is_empty() {
        return Err("host_not_in_allowlist");
    }
    let origin = parsed.origin().ascii_serialization().to_ascii_lowercase();
    let host_with_port = match parsed.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.clone(),
    };
    let in_allowlist = allowlist.iter().any(|entry| {
        let e = entry.trim().trim_end_matches('/').to_ascii_lowercase();
        !e.is_empty() && (e == host || e == host_with_port || e == origin)
    });
    if !in_allowlist {
        return Err("host_not_in_allowlist");
    }
    Ok(parsed)
}

fn load_suite_peer_allowlist() -> (String, bool, Vec<String>) {
    let lane = std::env::var("OVPT_SUITE_LANE")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| matches!(v.as_str(), "cloud" | "airgap" | "standalone"))
        .unwrap_or_else(|| "cloud".to_owned());
    let is_public_demo = std::env::var("OVPT_SUITE_PUBLIC_DEMO")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let allowlist = std::env::var("OVPT_SUITE_PEER_ALLOWLIST")
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (lane, is_public_demo, allowlist)
}

fn build_suite_peer_client() -> Option<reqwest::Client> {
    crate::tls::ensure_crypto_provider();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(800))
        .timeout(Duration::from_millis(SUITE_PEER_TIMEOUT_MS))
        .no_proxy()
        .build()
        .ok()
}

// ============================================================================
// 1. POST /api/v1/human/auth/step-up (Server-Enforced MFA Step-Up)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MfaStepUpRequestV1 {
    method: String,
    #[serde(default)]
    confirm_credential: Option<String>,
}

#[derive(Serialize)]
struct MfaStepUpResponseV1 {
    version: u8,
    step_up_token: String,
    method: String,
    verified_at: String,
    expires_at: String,
    expires_in_secs: u64,
    audit_event_id: String,
    audit_hash: String,
}

async fn mfa_step_up(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<MfaStepUpResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();
    let (_, req) = delegated_change_body::<MfaStepUpRequestV1>(
        Request::from_parts(parts, body),
        4096,
        invalid_m321_request,
    )
    .await?;
    if !matches!(req.method.as_str(), "reauth_credential" | "oidc_mfa") {
        return Err(invalid_m321_request());
    }
    let corr_id = correlation_id_from_headers(&headers);
    let selected = headers.clone();
    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if scope.mode() != ContextModeV1::Administration {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An Administration context is required for MFA step-up.",
                "review_permissions",
            ));
        }
        let principal_key = scope.principal().key().map_err(store_failure)?;
        let now = Utc::now().timestamp();
        match &proof.source {
            HumanProofSource::Local(_) => {
                let presented = req
                    .confirm_credential
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(mfa_step_up_required)?;
                let presented_digest: [u8; 32] = Sha256::digest(presented.as_bytes()).into();
                if !crate::audit::constant_time_eq(&presented_digest, &proof.digest) {
                    return Err(failure(
                        StatusCode::FORBIDDEN,
                        "mfa_step_up_invalid",
                        "Re-authentication proof does not match the active credential.",
                        "authenticate",
                    ));
                }
            }
            HumanProofSource::Oidc(oidc_proof) => {
                let fresh = oidc_proof.mfa_verified_at.is_some_and(|at| {
                    at <= now + 60 && now.saturating_sub(at) <= M321_MFA_FRESHNESS_SECS
                });
                if !fresh {
                    return Err(mfa_step_up_required());
                }
            }
        }
        let store = tenant.store.sqlite_api()?;
        let data = json!({
            "method": req.method,
            "context_id": context.id,
            "principal_key": principal_key,
            "correlation_id": corr_id,
            "expires_in_secs": M321_MFA_FRESHNESS_SECS,
        });
        let receipt = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AnyAuthenticated,
            M321_MFA_STEP_UP_KIND,
            data,
            &proof.redactor,
            &context,
        )?;
        let (token, verified_at, expires_at) = state.human.issue_mfa_step_up(
            proof.digest,
            &context.id,
            &principal_key,
            M321_MFA_FRESHNESS_SECS,
        );
        let verified_iso = DateTime::from_timestamp(verified_at, 0)
            .map(|d| d.to_rfc3339())
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        let expires_iso = DateTime::from_timestamp(expires_at, 0)
            .map(|d| d.to_rfc3339())
            .unwrap_or_else(|| {
                (Utc::now() + ChronoDuration::seconds(M321_MFA_FRESHNESS_SECS)).to_rfc3339()
            });
        Ok(Json(MfaStepUpResponseV1 {
            version: 1,
            step_up_token: token,
            method: req.method,
            verified_at: verified_iso,
            expires_at: expires_iso,
            expires_in_secs: M321_MFA_FRESHNESS_SECS as u64,
            audit_event_id: receipt.audit_event_id,
            audit_hash: receipt.audit_hash,
        }))
    })
    .await
}

#[allow(clippy::too_many_arguments)]
fn append_m321_audit(
    state: &GatewayState,
    proof: &VerifiedHuman,
    tenant: &TenantState,
    store: &Store,
    scope: &AuthorizedScopeV1,
    auth: M321WriteAuth,
    kind: &str,
    data: Value,
    extra_redactor: &Redactor,
    context: &RegisteredContext,
) -> ApiResult<crate::audit::human::m321_suite::M321AuditWriteReceiptV1> {
    if let Some(owned) = &state.owned_human {
        let index = owned_context_source(state, proof, tenant)?;
        owned.m321_append_audited_event(
            index,
            store,
            scope,
            auth,
            kind,
            data,
            extra_redactor,
            || session_still_authorized(state, proof, context),
        )
    } else {
        store
            .m321_append_audited_event(None, scope, auth, kind, data, extra_redactor, || {
                session_still_authorized(state, proof, context)
            })
            .map_err(store_failure)
    }
}

// ============================================================================
// 2. POST /api/v1/human/approvals/batch-decide (LEV-04 / AIG-L01)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchDecideRequestV1 {
    ids: Vec<String>,
    decision: String,
    reason: String,
    #[serde(default)]
    ttl_minutes: Option<u32>,
    #[serde(default)]
    batch_id: Option<String>,
    #[serde(default)]
    item_kinds: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
struct BatchDecideItemSuccessV1 {
    id: String,
    decision: String,
    audit_event_id: String,
    audit_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl_minutes: Option<u32>,
}

#[derive(Serialize)]
struct BatchDecideItemFailureV1 {
    id: String,
    error: String,
}

#[derive(Serialize)]
struct BatchDecideResponseV1 {
    version: u8,
    batch_id: String,
    decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl_minutes: Option<u32>,
    decided_at: String,
    succeeded: Vec<BatchDecideItemSuccessV1>,
    failed: Vec<BatchDecideItemFailureV1>,
    batch_audit_event_id: String,
    batch_audit_hash: String,
}

async fn approvals_batch_decide(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<BatchDecideResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();

    // Pre-body authorization check: fail closed 403 before parsing body
    let preflight_headers = headers.clone();
    let preflight_selected = headers.clone();
    run_human_writer(
        &state,
        &proof,
        Some(&preflight_selected),
        move |state, proof| {
            let (_, tenant, scope) =
                selected_context_for_writer(&state, &proof, &preflight_headers)?;
            if !M321WriteAuth::AdminApproveLaunch.permits(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "This administration context does not hold ApproveLaunch.",
                    "review_permissions",
                ));
            }
            let _ = tenant.store.sqlite_api()?;
            Ok(())
        },
    )
    .await?;

    let (_, req) = delegated_change_body::<BatchDecideRequestV1>(
        Request::from_parts(parts, body),
        M321_BODY_MAX_BYTES,
        invalid_m321_request,
    )
    .await?;

    if req.ids.is_empty() || req.ids.len() > MAX_BATCH_DECIDE_ITEMS {
        return Err(invalid_m321_request());
    }
    let normalized_decision = match req.decision.trim() {
        "approve" => "approve",
        "reject" | "deny" => "deny",
        _ => return Err(invalid_m321_request()),
    };
    if let Some(ttl) = req.ttl_minutes
        && !(1..=1440).contains(&ttl)
    {
        return Err(invalid_m321_request());
    }
    let batch_id = match req.batch_id.as_deref() {
        Some(raw) => {
            let parsed = Uuid::parse_str(raw.trim()).map_err(|_| invalid_m321_request())?;
            if parsed.is_nil() {
                return Err(invalid_m321_request());
            }
            parsed.to_string()
        }
        None => Uuid::new_v4().to_string(),
    };

    // Deduplicate while preserving order & validating IDs
    let mut unique_ids = Vec::with_capacity(req.ids.len());
    let mut seen = HashSet::new();
    for raw_id in req.ids {
        let trimmed = raw_id.trim();
        if trimmed.is_empty()
            || trimmed.len() > 256
            || trimmed
                .chars()
                .any(|c| c.is_control() || is_forbidden_bidi_char(c))
        {
            return Err(invalid_m321_request());
        }
        if seen.insert(trimmed.to_owned()) {
            unique_ids.push(trimmed.to_owned());
        }
    }
    let reason_raw = req.reason;
    let ttl_minutes = req.ttl_minutes;
    let item_kinds = req.item_kinds.unwrap_or_default();
    let corr_id = correlation_id_from_headers(&headers);
    let selected = headers.clone();

    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if !M321WriteAuth::AdminApproveLaunch.permits(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "This administration context does not hold ApproveLaunch.",
                "review_permissions",
            ));
        }
        let store = tenant.store.sqlite_api()?;
        let clean_reason = validate_safe_text(&reason_raw, 3, 512, &proof.redactor)?;
        let redacted_reason = store.redactor_union(&proof.redactor).text(&clean_reason);
        let actor_display_name = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned
                .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
                .unwrap_or_else(|| "Operator".to_owned())
        } else {
            "Operator".to_owned()
        };
        let now_ms = Utc::now().timestamp_millis();
        let decided_at = Utc::now().to_rfc3339();

        let mut succeeded = Vec::new();
        let mut failed = Vec::new();

        for item_id in &unique_ids {
            let kind = item_kinds
                .get(item_id)
                .map(String::as_str)
                .unwrap_or("approval");
            let op_id = Uuid::new_v4().to_string();

            // 1. Try standard guard_v1 approval decision first when kind == "approval" and ID is valid guard eval ID
            if kind == "approval"
                && guard_telemetry::valid_approval_id(item_id)
                && let Some(owned) = &state.owned_human
            {
                let index = owned_context_source(&state, &proof, &tenant)?;
                match owned.record_human_approval_decision(
                    index,
                    store,
                    &scope,
                    |id, slug| {
                        proof
                            .authorized_data_workspaces()
                            .is_none_or(|allowed| allowed.allows_str(id, slug))
                    },
                    item_id,
                    &op_id,
                    normalized_decision,
                    Some(&format!("[batch:{batch_id}] {redacted_reason}")),
                    &actor_display_name,
                    now_ms,
                    || session_still_authorized(&state, &proof, &context),
                ) {
                    Ok(stored) => {
                        succeeded.push(BatchDecideItemSuccessV1 {
                            id: item_id.clone(),
                            decision: normalized_decision.to_owned(),
                            audit_event_id: stored.audit_event_id,
                            audit_hash: stored.audit_hash,
                            ttl_minutes,
                        });
                        continue;
                    }
                    Err((status, _)) if status == StatusCode::CONFLICT => {
                        failed.push(BatchDecideItemFailureV1 {
                            id: item_id.clone(),
                            error: "already_decided_or_expired".to_owned(),
                        });
                        continue;
                    }
                    Err((status, _)) if status == StatusCode::FORBIDDEN => {
                        failed.push(BatchDecideItemFailureV1 {
                            id: item_id.clone(),
                            error: "permission_denied".to_owned(),
                        });
                        continue;
                    }
                    Err((status, _)) if status == StatusCode::NOT_FOUND => {
                        // Fall through to check egress/personal request IDs below
                    }
                    Err((_, err_json)) => {
                        let code = err_json
                            .0
                            .get("error")
                            .and_then(|e| e.get("code"))
                            .and_then(Value::as_str)
                            .unwrap_or("decision_failed");
                        failed.push(BatchDecideItemFailureV1 {
                            id: item_id.clone(),
                            error: code.to_owned(),
                        });
                        continue;
                    }
                }
            }

            // 2. Egress temporary authorization (1-click TTL) or personal egress request decision
            if kind == "egress_request"
                || item_id.starts_with("req_")
                || item_id.starts_with("egress:")
            {
                let per_item_data = json!({
                    "batch_id": batch_id,
                    "request_id": item_id,
                    "decision": normalized_decision,
                    "reason": redacted_reason,
                    "ttl_minutes": ttl_minutes,
                    "actor": actor_display_name,
                    "correlation_id": corr_id,
                    "decided_at": decided_at,
                });
                match append_m321_audit(
                    &state,
                    &proof,
                    &tenant,
                    store,
                    &scope,
                    M321WriteAuth::AdminApproveLaunch,
                    M321_EGRESS_TEMP_GRANT_KIND,
                    per_item_data,
                    &proof.redactor,
                    &context,
                ) {
                    Ok(rec) => {
                        succeeded.push(BatchDecideItemSuccessV1 {
                            id: item_id.clone(),
                            decision: normalized_decision.to_owned(),
                            audit_event_id: rec.audit_event_id,
                            audit_hash: rec.audit_hash,
                            ttl_minutes,
                        });
                    }
                    Err(_) => {
                        failed.push(BatchDecideItemFailureV1 {
                            id: item_id.clone(),
                            error: "audit_write_failed".to_owned(),
                        });
                    }
                }
            } else {
                failed.push(BatchDecideItemFailureV1 {
                    id: item_id.clone(),
                    error: "not_found".to_owned(),
                });
            }
        }

        // Write consolidated batch audit record referencing batch_id and all item results
        let batch_summary_data = json!({
            "batch_id": batch_id,
            "decision": normalized_decision,
            "reason": redacted_reason,
            "ttl_minutes": ttl_minutes,
            "actor": actor_display_name,
            "correlation_id": corr_id,
            "requested_count": unique_ids.len(),
            "succeeded_count": succeeded.len(),
            "failed_count": failed.len(),
            "succeeded": succeeded.iter().map(|s| json!({
                "id": s.id,
                "audit_event_id": s.audit_event_id,
            })).collect::<Vec<_>>(),
            "failed": failed.iter().map(|f| json!({
                "id": f.id,
                "error": f.error,
            })).collect::<Vec<_>>(),
            "decided_at": decided_at,
        });
        let batch_audit = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AdminApproveLaunch,
            M321_BATCH_APPROVAL_KIND,
            batch_summary_data,
            &proof.redactor,
            &context,
        )?;

        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        Ok(Json(BatchDecideResponseV1 {
            version: 1,
            batch_id,
            decision: req.decision,
            ttl_minutes,
            decided_at,
            succeeded,
            failed,
            batch_audit_event_id: batch_audit.audit_event_id,
            batch_audit_hash: batch_audit.audit_hash,
        }))
    })
    .await
}

// ============================================================================
// 3. GET /api/v1/human/suite/pending-summary & approvals-feed (LEV-04)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SuitePendingBucketV1 {
    pub kind: String,
    pub count: usize,
    pub target_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SuitePendingItemV1 {
    pub id: String,
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    pub priority: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub target_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct SuitePendingSummaryV1 {
    pub app: String,
    pub total_pending: usize,
    pub urgent_count: usize,
    pub buckets: Vec<SuitePendingBucketV1>,
    pub items: Vec<SuitePendingItemV1>,
    pub generated_at: String,
}

fn compute_priority(expires_at: Option<&str>, now: DateTime<Utc>) -> &'static str {
    if let Some(raw) = expires_at
        && let Ok(dt) = DateTime::parse_from_rfc3339(raw)
        && dt.with_timezone(&Utc) <= now + ChronoDuration::minutes(30)
    {
        return "high";
    }
    "normal"
}

/// Check whether a personal egress unlock request's `workspace_id` field (which
/// callers may submit either as a canonical UUID or as a normalized workspace
/// slug such as `"ws-alice-001"`) is permitted by an OIDC-scoped
/// `AuthorizedDataWorkspacesV1` allowlist. Fails closed on nil UUIDs, malformed
/// strings, or missing `"public"` slug for unscoped requests.
fn personal_request_workspace_allowed(
    allowed: &crate::api::oidc::AuthorizedDataWorkspacesV1,
    workspace_ref: Option<&str>,
) -> bool {
    let Some(raw) = workspace_ref else {
        return allowed.allows(None, None);
    };
    if raw.chars().any(char::is_control) {
        return false;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return allowed.allows(None, None);
    }
    if let Ok(id) = Uuid::parse_str(trimmed) {
        !id.is_nil() && allowed.allows(Some(id), None)
    } else {
        crate::aifm::normalize_data_workspace_slug(trimmed)
            .is_some_and(|slug| allowed.allowed_slugs.contains(&slug))
    }
}

fn build_local_pending_summary(
    state: &GatewayState,
    proof: &VerifiedHuman,
    tenant: &TenantState,
    scope: &AuthorizedScopeV1,
) -> ApiResult<SuitePendingSummaryV1> {
    let now = Utc::now();
    let store = tenant.store.sqlite_api()?;
    let mut items: Vec<SuitePendingItemV1> = Vec::new();
    let mut approval_count = 0usize;
    let mut egress_count = 0usize;

    if scope.mode() == ContextModeV1::Administration {
        if let Some(owned) = &state.owned_human {
            let index = owned_context_source(state, proof, tenant)?;
            // Pending Guard approvals
            if let Ok(approvals) = owned.human_approvals(index, store, scope, &proof.redactor) {
                for item in approvals.items {
                    if item.status != "pending" {
                        continue;
                    }
                    if let Some(allowed) = proof.authorized_data_workspaces()
                        && !allowed.allows_str(
                            item.data_workspace_id.as_deref(),
                            item.data_workspace_slug.as_deref(),
                        )
                    {
                        continue;
                    }
                    approval_count += 1;
                    let priority = compute_priority(item.expires_at.as_deref(), now);
                    items.push(SuitePendingItemV1 {
                        id: item.approval_id.clone(),
                        kind: "approval".to_owned(),
                        title: if item.action_summary.is_empty() {
                            item.action_label
                        } else {
                            item.action_summary
                        },
                        workspace: item
                            .data_workspace_slug
                            .or(item.data_workspace_id)
                            .or(Some(item.target_scope_label)),
                        priority: priority.to_owned(),
                        created_at: item.requested_at,
                        expires_at: item.expires_at,
                        target_path: format!("/approvals?inspect={}", item.approval_id),
                        actor: Some(item.requester_display_name),
                        app: Some("ai-guard".to_owned()),
                    });
                }
            }
            // Pending egress review attempts
            let allowed = proof.authorized_data_workspaces();
            let egress_visible = |dws_id: Option<&str>, dws_slug: Option<&str>| {
                allowed.is_some_and(|a| a.allows_str(dws_id, dws_slug))
            };
            let egress_filter = allowed.map(|_| {
                &egress_visible
                    as crate::audit::human::guard_telemetry::DataWorkspaceScopePredicate<'_>
            });
            let query = HumanEgressAttemptsQueryV1 {
                limit: 50,
                cursor_seq: None,
                outcome: Some("review".to_owned()),
                session_id: None,
                host: None,
            };
            if let Ok(attempts) = owned.human_egress_attempts(
                index,
                store,
                scope,
                &query,
                egress_filter,
                &proof.redactor,
            ) {
                for attempt in attempts.items {
                    if attempt.outcome != "review" {
                        continue;
                    }
                    egress_count += 1;
                    items.push(SuitePendingItemV1 {
                        id: attempt.attempt_id.clone(),
                        kind: "egress_request".to_owned(),
                        title: format!("Egress {}", attempt.destination),
                        workspace: attempt.session_id.or(Some(attempt.session_label)),
                        priority: "normal".to_owned(),
                        created_at: attempt.observed_at,
                        expires_at: None,
                        target_path: format!(
                            "/approvals?tab=egress&inspect={}",
                            attempt.attempt_id
                        ),
                        actor: None,
                        app: Some("ai-guard".to_owned()),
                    });
                }
            }
        }
        // Personal unlock requests: tenant-wide review requires ApproveEgress or
        // ReadTenantMetadata. ApproveLaunch-only Administration sees only the caller.
        let can_review_tenant_egress =
            crate::audit::human::m321_suite::m321_can_review_tenant_personal_egress(scope);
        let caller_id = canonical_principal_id(scope.principal())?;
        let owner_filter = if can_review_tenant_egress {
            None
        } else {
            Some(caller_id.as_str())
        };
        let personal_reqs = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(state, proof, tenant)?;
            owned
                .m321_list_personal_pending_requests(index, store, scope, owner_filter)
                .unwrap_or_default()
        } else {
            store
                .m321_list_personal_pending_requests(None, scope, owner_filter)
                .unwrap_or_default()
        };
        for req in personal_reqs {
            if let Some(allowed) = proof.authorized_data_workspaces()
                && !personal_request_workspace_allowed(allowed, req.workspace_id.as_deref())
            {
                continue;
            }
            egress_count += 1;
            items.push(SuitePendingItemV1 {
                id: req.request_id.clone(),
                kind: "egress_request".to_owned(),
                title: format!("Egress {}:{} ({})", req.host, req.port, req.protocol),
                workspace: req.workspace_id,
                priority: "high".to_owned(),
                created_at: req.created_at,
                expires_at: None,
                target_path: format!("/approvals?tab=egress&inspect={}", req.request_id),
                actor: if req.owner_display_name.is_empty() {
                    Some(req.owner_principal_id)
                } else {
                    Some(req.owner_display_name)
                },
                app: Some("ai-guard".to_owned()),
            });
        }
    } else {
        // Personal mode: STRICTLY caller's own pending requests only — ZERO admin/other-user leak!
        let caller_id = canonical_principal_id(scope.principal())?;
        let personal_reqs = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(state, proof, tenant)?;
            owned
                .m321_list_personal_pending_requests(index, store, scope, Some(&caller_id))
                .unwrap_or_default()
        } else {
            store
                .m321_list_personal_pending_requests(None, scope, Some(&caller_id))
                .unwrap_or_default()
        };
        for req in personal_reqs {
            if let Some(allowed) = proof.authorized_data_workspaces()
                && !personal_request_workspace_allowed(allowed, req.workspace_id.as_deref())
            {
                continue;
            }
            egress_count += 1;
            items.push(SuitePendingItemV1 {
                id: req.request_id.clone(),
                kind: "egress_request".to_owned(),
                title: format!("Egress {}:{}", req.host, req.port),
                workspace: req.workspace_id,
                priority: "normal".to_owned(),
                created_at: req.created_at,
                expires_at: None,
                target_path: "/workspaces?tab=blocks".to_owned(),
                actor: None,
                app: Some("ai-guard".to_owned()),
            });
        }
    }

    let urgent_count = items.iter().filter(|i| i.priority == "high").count();
    let total_pending = items.len();
    let mut buckets = Vec::new();
    if scope.mode() == ContextModeV1::Administration {
        buckets.push(SuitePendingBucketV1 {
            kind: "approval".to_owned(),
            count: approval_count,
            target_path: "/approvals?filter=pending".to_owned(),
        });
    }
    buckets.push(SuitePendingBucketV1 {
        kind: "egress_request".to_owned(),
        count: egress_count,
        target_path: if scope.mode() == ContextModeV1::Administration {
            "/approvals?tab=egress".to_owned()
        } else {
            "/workspaces?tab=blocks".to_owned()
        },
    });

    Ok(SuitePendingSummaryV1 {
        app: "ai-guard".to_owned(),
        total_pending,
        urgent_count,
        buckets,
        items,
        generated_at: now.to_rfc3339(),
    })
}

async fn suite_pending_summary(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<SuitePendingSummaryV1>> {
    let (mut parts, _body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let headers = parts.headers.clone();
    if verify_suite_bridge_token(&headers, &state.redactor)?.is_some() {
        let now = Utc::now();
        return Ok(Json(SuitePendingSummaryV1 {
            app: "ai-guard".to_owned(),
            total_pending: 0,
            urgent_count: 0,
            buckets: vec![
                SuitePendingBucketV1 {
                    kind: "approval".to_owned(),
                    count: 0,
                    target_path: "/approvals?filter=pending".to_owned(),
                },
                SuitePendingBucketV1 {
                    kind: "egress_request".to_owned(),
                    count: 0,
                    target_path: "/approvals?tab=egress".to_owned(),
                },
            ],
            items: Vec::new(),
            generated_at: now.to_rfc3339(),
        }));
    }
    let proof =
        <VerifiedHuman as axum::extract::FromRequestParts<GatewayState>>::from_request_parts(
            &mut parts, &state,
        )
        .await?;
    let selected = headers.clone();
    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context(&state, &proof, &headers)?;
        let summary = build_local_pending_summary(&state, &proof, &tenant, &scope)?;
        reauthenticate(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        let val = serde_json::to_value(&summary).map_err(|_| invalid_m321_request())?;
        if proof.redactor.value(&val) != val {
            return Err(store_failure(anyhow::anyhow!(
                "suite pending summary requires redaction"
            )));
        }
        Ok(Json(summary))
    })
    .await
}

#[derive(Serialize)]
struct SuiteFeedSourceStatusV1 {
    app: String,
    status: String,
    total_pending: usize,
    urgent_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
struct SuiteApprovalsFeedResponseV1 {
    version: u8,
    lane: String,
    total_pending: usize,
    urgent_count: usize,
    sources: Vec<SuiteFeedSourceStatusV1>,
    items: Vec<SuitePendingItemV1>,
    generated_at: String,
}

async fn suite_approvals_feed(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<SuiteApprovalsFeedResponseV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let bearer_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let corr_id = correlation_id_from_headers(&headers);
    let headers_for_local = headers.clone();
    let selected = headers.clone();
    let (local_summary, actor_sub_for_peers) =
        run_human(&state, &proof, Some(&selected), move |state, proof| {
            let (context, tenant, scope) = selected_context(&state, &proof, &headers_for_local)?;
            let summary = build_local_pending_summary(&state, &proof, &tenant, &scope)?;
            let actor_sub = canonical_principal_id(scope.principal())?;
            reauthenticate(&state, &proof)?;
            context.ensure_valid().map_err(state_failure)?;
            Ok((summary, actor_sub))
        })
        .await?;
    let bridge_token = configured_suite_bridge_token();

    let (lane, is_public_demo, allowlist) = load_suite_peer_allowlist();
    let mut sources = vec![SuiteFeedSourceStatusV1 {
        app: "ai-guard".to_owned(),
        status: "ok".to_owned(),
        total_pending: local_summary.total_pending,
        urgent_count: local_summary.urgent_count,
        error: None,
    }];
    let mut all_items = local_summary.items;

    let peer_specs: [(&str, &str, &str); 5] = [
        (
            "aifm",
            "OVPT_SUITE_AIFM_URL",
            "/api/v1/console/suite/pending-summary",
        ),
        ("dam", "OVPT_SUITE_DAM_URL", "/v1/suite/pending-summary"),
        (
            "hector",
            "OVPT_SUITE_HECTOR_URL",
            "/v1/suite/pending-summary",
        ),
        (
            "unleash",
            "OVPT_SUITE_UNLEASH_URL",
            "/api/v1/suite/pending-summary",
        ),
        (
            "ops-console",
            "OVPT_SUITE_OPS_CONSOLE_URL",
            "/api/suite/pending-summary",
        ),
    ];

    if let Some(client) = build_suite_peer_client() {
        let mut futures = Vec::new();
        for (app_id, env_var, path) in peer_specs {
            let Ok(raw_base) = std::env::var(env_var) else {
                continue;
            };
            if raw_base.trim().is_empty() {
                continue;
            }
            match validate_suite_peer_url(&raw_base, app_id, &lane, is_public_demo, &allowlist) {
                Ok(mut target_url) => {
                    target_url.set_path(path);
                    target_url.set_query(None);
                    let client = client.clone();
                    let auth = bearer_header.clone();
                    let corr = corr_id.clone();
                    let outbound_corr = crate::observability::current_or_fresh_correlation();
                    let bridge = bridge_token.clone();
                    let actor = actor_sub_for_peers.clone();
                    futures.push(tokio::spawn(async move {
                        let mut req = outbound_corr.apply_to_reqwest(
                            client
                                .get(target_url)
                                .header(header::ACCEPT, "application/json")
                                .header(M321_CORRELATION_HEADER, corr)
                                .header(M321_SUITE_ACTOR_SUB_HEADER, actor),
                        );
                        if let Some(bt) = bridge {
                            req = req.header(M321_SUITE_BRIDGE_TOKEN_HEADER, bt);
                        }
                        if let Some(auth_val) = auth {
                            req = req.header(header::AUTHORIZATION, auth_val);
                        }
                        let resp = match req.send().await {
                            Ok(r) => r,
                            Err(_) => {
                                return (
                                    SuiteFeedSourceStatusV1 {
                                        app: app_id.to_owned(),
                                        status: "degraded".to_owned(),
                                        total_pending: 0,
                                        urgent_count: 0,
                                        error: Some("peer_timeout_or_unreachable".to_owned()),
                                    },
                                    Vec::new(),
                                );
                            }
                        };
                        if !resp.status().is_success() {
                            return (
                                SuiteFeedSourceStatusV1 {
                                    app: app_id.to_owned(),
                                    status: "degraded".to_owned(),
                                    total_pending: 0,
                                    urgent_count: 0,
                                    error: Some(format!("http_{}", resp.status().as_u16())),
                                },
                                Vec::new(),
                            );
                        }
                        let Ok(bytes) = resp.bytes().await else {
                            return (
                                SuiteFeedSourceStatusV1 {
                                    app: app_id.to_owned(),
                                    status: "degraded".to_owned(),
                                    total_pending: 0,
                                    urgent_count: 0,
                                    error: Some("read_error".to_owned()),
                                },
                                Vec::new(),
                            );
                        };
                        if bytes.len() > SUITE_PEER_MAX_BODY_BYTES {
                            return (
                                SuiteFeedSourceStatusV1 {
                                    app: app_id.to_owned(),
                                    status: "degraded".to_owned(),
                                    total_pending: 0,
                                    urgent_count: 0,
                                    error: Some("payload_too_large".to_owned()),
                                },
                                Vec::new(),
                            );
                        }
                        match serde_json::from_slice::<SuitePendingSummaryV1>(&bytes) {
                            Ok(mut parsed) => {
                                for it in &mut parsed.items {
                                    if it.app.is_none() {
                                        it.app = Some(app_id.to_owned());
                                    }
                                }
                                (
                                    SuiteFeedSourceStatusV1 {
                                        app: app_id.to_owned(),
                                        status: "ok".to_owned(),
                                        total_pending: parsed.total_pending,
                                        urgent_count: parsed.urgent_count,
                                        error: None,
                                    },
                                    parsed.items,
                                )
                            }
                            Err(_) => (
                                SuiteFeedSourceStatusV1 {
                                    app: app_id.to_owned(),
                                    status: "degraded".to_owned(),
                                    total_pending: 0,
                                    urgent_count: 0,
                                    error: Some("invalid_peer_schema".to_owned()),
                                },
                                Vec::new(),
                            ),
                        }
                    }));
                }
                Err(reason) => {
                    sources.push(SuiteFeedSourceStatusV1 {
                        app: app_id.to_owned(),
                        status: "blocked".to_owned(),
                        total_pending: 0,
                        urgent_count: 0,
                        error: Some(reason.to_owned()),
                    });
                }
            }
        }

        for handle in futures {
            if let Ok((src, peer_items)) = handle.await {
                sources.push(src);
                all_items.extend(peer_items);
            }
        }
    }

    // Sort by urgency (high -> normal -> low), then expires_at ascending, then created_at descending
    // using canonical UTC instants so mixed RFC 3339 offsets compare accurately.
    all_items.sort_by(|a, b| {
        let parse_rfc3339_utc = |raw: &str| -> Option<(i64, u32)> {
            let s = raw.trim();
            let b = s.as_bytes();
            if b.len() < 20
                || b[4] != b'-'
                || b[7] != b'-'
                || !matches!(b[10], b'T' | b't' | b' ')
                || b[13] != b':'
                || b[16] != b':'
            {
                return None;
            }
            let year: i64 = s.get(0..4)?.parse().ok()?;
            let month: i64 = s.get(5..7)?.parse().ok()?;
            let day: i64 = s.get(8..10)?.parse().ok()?;
            let hour: i64 = s.get(11..13)?.parse().ok()?;
            let minute: i64 = s.get(14..16)?.parse().ok()?;
            let second: i64 = s.get(17..19)?.parse().ok()?;
            let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
            let max_day = match month {
                1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
                4 | 6 | 9 | 11 => 30,
                2 => {
                    if is_leap {
                        29
                    } else {
                        28
                    }
                }
                _ => return None,
            };
            if !(1..=max_day).contains(&day)
                || !(0..=23).contains(&hour)
                || !(0..=59).contains(&minute)
                || !(0..=60).contains(&second)
            {
                return None;
            }
            let mut idx = 19usize;
            let mut nanos: u32 = 0;
            if b.get(idx) == Some(&b'.') {
                idx += 1;
                let frac_start = idx;
                while idx < b.len() && b[idx].is_ascii_digit() {
                    idx += 1;
                }
                if idx == frac_start {
                    return None;
                }
                let mut scale: u32 = 100_000_000;
                for &digit in &b[frac_start..idx] {
                    if scale == 0 {
                        break;
                    }
                    nanos += u32::from(digit - b'0') * scale;
                    scale /= 10;
                }
            }
            let tz = s.get(idx..)?;
            let offset_secs: i64 = if tz.eq_ignore_ascii_case("Z") {
                0
            } else {
                let tb = tz.as_bytes();
                if tb.len() != 6 || tb[3] != b':' || !matches!(tb[0], b'+' | b'-') {
                    return None;
                }
                let oh: i64 = tz.get(1..3)?.parse().ok()?;
                let om: i64 = tz.get(4..6)?.parse().ok()?;
                if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
                    return None;
                }
                let sign = if tb[0] == b'-' { -1 } else { 1 };
                sign * (oh * 3600 + om * 60)
            };
            // Howard Hinnant civil-from-days (days since 1970-01-01).
            let y = year - i64::from(month <= 2);
            let era = if y >= 0 { y } else { y - 399 } / 400;
            let yoe = y - era * 400;
            let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
            let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
            let days = era * 146_097 + doe - 719_468;
            let (base_sec, subsec_nanos) = if second == 60 {
                (59, 1_000_000_000u32 + nanos)
            } else {
                (second, nanos)
            };
            let utc_secs = days * 86_400 + hour * 3600 + minute * 60 + base_sec - offset_secs;
            Some((utc_secs, subsec_nanos))
        };
        let rank = |p: &str| match p {
            "high" => 0u8,
            "normal" => 1u8,
            _ => 2u8,
        };
        rank(&a.priority)
            .cmp(&rank(&b.priority))
            .then_with(|| match (&a.expires_at, &b.expires_at) {
                (Some(x), Some(y)) => match (parse_rfc3339_utc(x), parse_rfc3339_utc(y)) {
                    (Some(tx), Some(ty)) => tx.cmp(&ty),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => x.cmp(y),
                },
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            })
            .then_with(|| {
                match (
                    parse_rfc3339_utc(&a.created_at),
                    parse_rfc3339_utc(&b.created_at),
                ) {
                    (Some(ta), Some(tb)) => tb.cmp(&ta),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => a.created_at.cmp(&b.created_at),
                }
            })
    });

    let total_pending: usize = sources.iter().map(|s| s.total_pending).sum();
    let urgent_count: usize = sources.iter().map(|s| s.urgent_count).sum();

    Ok(Json(SuiteApprovalsFeedResponseV1 {
        version: 1,
        lane,
        total_pending,
        urgent_count,
        sources,
        items: all_items,
        generated_at: Utc::now().to_rfc3339(),
    }))
}

// ============================================================================
// 4. POST /api/v1/human/policies/models/toggle (LEV-09 / UC-AIG-028)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TogglePolicyModelRequestV1 {
    #[serde(default)]
    policy_id: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
    model_id: String,
    allowed: bool,
    #[serde(default)]
    set_as_default: Option<bool>,
    #[serde(default)]
    fallback_default_model_id: Option<String>,
}

#[derive(Serialize)]
struct TogglePolicyModelResponseV1 {
    version: u8,
    policy_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_id: Option<String>,
    model_id: String,
    allowed: bool,
    is_default: bool,
    policy: EnterpriseWorkspacePolicyV1,
    updated_at: String,
    audit_event_id: String,
    audit_hash: String,
}

async fn policies_models_toggle(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<TogglePolicyModelResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();

    let preflight_headers = headers.clone();
    let preflight_selected = headers.clone();
    run_human_writer(
        &state,
        &proof,
        Some(&preflight_selected),
        move |state, proof| {
            let (_, tenant, scope) =
                selected_context_for_writer(&state, &proof, &preflight_headers)?;
            if !has_enterprise_governance_write(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "An org-admin Administration context is required to toggle policy models.",
                    "review_permissions",
                ));
            }
            let _ = tenant.store.sqlite_api()?;
            Ok(())
        },
    )
    .await?;

    let (_, req) = delegated_change_body::<TogglePolicyModelRequestV1>(
        Request::from_parts(parts, body),
        8192,
        invalid_m321_request,
    )
    .await?;

    let model_id = req.model_id.trim().to_owned();
    if !valid_model_id_token(&model_id) {
        return Err(invalid_m321_request());
    }
    if let Some(fb) = req.fallback_default_model_id.as_deref()
        && !valid_model_id_token(fb)
    {
        return Err(invalid_m321_request());
    }
    let policy_id = req
        .policy_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .unwrap_or("default")
        .to_owned();
    let provider_id = req
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .map(str::to_owned);
    let set_as_default = req.set_as_default.unwrap_or(false);
    let fallback_default = req
        .fallback_default_model_id
        .as_deref()
        .map(str::trim)
        .map(str::to_owned);
    let allowed = req.allowed;
    let selected = headers.clone();

    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if !has_enterprise_governance_write(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An org-admin Administration context is required to toggle policy models.",
                "review_permissions",
            ));
        }
        let store = tenant.store.sqlite_api()?;
        let mut policy = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned.m321_read_workspace_policy_for_toggle(index, store, &scope)?
        } else {
            store
                .m321_read_workspace_policy_for_toggle(None, &scope)
                .map_err(store_failure)?
        };

        let is_wildcard = policy.allowed_model_ids.iter().any(|m| m.trim() == "*");
        if allowed {
            if !is_wildcard
                && !policy
                    .allowed_model_ids
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case(&model_id))
            {
                if policy.allowed_model_ids.len() >= 64 {
                    return Err(failure(
                        StatusCode::BAD_REQUEST,
                        "model_limit_reached",
                        "Maximum of 64 explicit allowed models reached.",
                        "none",
                    ));
                }
                policy.allowed_model_ids.push(model_id.clone());
            }
            if set_as_default {
                policy.default_model_id = model_id.clone();
            }
        } else {
            // Disabling a model
            let disabling_default = policy.default_model_id.eq_ignore_ascii_case(&model_id);
            if disabling_default {
                if let Some(fb) = fallback_default {
                    if fb.eq_ignore_ascii_case(&model_id) {
                        return Err(invalid_m321_request());
                    }
                    policy.default_model_id = fb.clone();
                    if !is_wildcard
                        && !policy
                            .allowed_model_ids
                            .iter()
                            .any(|m| m.eq_ignore_ascii_case(&fb))
                    {
                        policy.allowed_model_ids.push(fb);
                    }
                } else {
                    return Err(failure(
                        StatusCode::CONFLICT,
                        "default_model_protected",
                        "Cannot restrict the active default model without choosing a fallback default model.",
                        "none",
                    ));
                }
            }
            if is_wildcard {
                // Convert wildcard into explicit list containing at least the default model (excluding toggled-off model)
                let mut explicit = vec![policy.default_model_id.clone()];
                if !policy
                    .default_model_id
                    .eq_ignore_ascii_case(DEFAULT_ENTERPRISE_MODEL_ID)
                    && !model_id.eq_ignore_ascii_case(DEFAULT_ENTERPRISE_MODEL_ID)
                {
                    explicit.push(DEFAULT_ENTERPRISE_MODEL_ID.to_owned());
                }
                policy.allowed_model_ids = explicit;
            } else {
                policy
                    .allowed_model_ids
                    .retain(|m| !m.eq_ignore_ascii_case(&model_id));
                if policy.allowed_model_ids.is_empty() {
                    policy.allowed_model_ids.push(policy.default_model_id.clone());
                }
            }
        }

        let actor_display_name = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned
                .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
                .unwrap_or_else(|| "Administrator".to_owned())
        } else {
            "Administrator".to_owned()
        };

        let stored = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned.enterprise_update_workspace_policy(
                index,
                store,
                &scope,
                policy,
                &actor_display_name,
                &proof.redactor,
                || session_still_authorized(&state, &proof, &context),
            )?
        } else {
            store
                .enterprise_update_workspace_policy(
                    None,
                    &scope,
                    policy,
                    &actor_display_name,
                    &proof.redactor,
                    || session_still_authorized(&state, &proof, &context),
                )
                .map_err(store_failure)?
        };

        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        let final_allowed = stored.policy.allows_model(&model_id);
        let is_default = stored.policy.default_model_id.eq_ignore_ascii_case(&model_id);
        Ok(Json(TogglePolicyModelResponseV1 {
            version: 1,
            policy_id,
            provider_id,
            model_id,
            allowed: final_allowed,
            is_default,
            policy: stored.policy,
            updated_at: stored.updated_at,
            audit_event_id: stored.audit_event_id,
            audit_hash: stored.audit_hash,
        }))
    })
    .await
}

// ============================================================================
// 5. GET /api/v1/human/me/requests-and-blocks & POST /human/me/egress-request (LEV-21)
// ============================================================================

#[derive(Serialize)]
struct PersonalRequestsSummaryCountsV1 {
    blocked_count: usize,
    pending_requests_count: usize,
    resolved_count: usize,
}

#[derive(Serialize)]
struct PersonalRequestsAndBlocksResponseV1 {
    version: u8,
    principal_id: String,
    blocks: Vec<PersonalBlockItemV1>,
    requests: Vec<PersonalUnlockRequestItemV1>,
    summary: PersonalRequestsSummaryCountsV1,
    evaluated_at: String,
    read_receipt: HumanReadReceiptV1,
}

async fn me_requests_and_blocks(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<PersonalRequestsAndBlocksResponseV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let selected = headers.clone();
    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context(&state, &proof, &headers)?;
        let caller_id = canonical_principal_id(scope.principal())?;
        let mut owned_ids = HashSet::new();
        if let Some(aifm) = &state.aifm
            && let Some(tenant_uuid) = aifm.resolve_human_tenant_uuid(&tenant.tenant_id)
            && let Ok(ws_list) = aifm.list_persistent_workspaces_for_human_scoped(
                tenant_uuid,
                Some(&caller_id),
                None,
            )
        {
            for ws in ws_list.items {
                owned_ids.insert(ws.workspace_id.to_string());
            }
        }
        let store = tenant.store.sqlite_api()?;
        let snapshot = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned.m321_personal_requests_and_blocks(
                index,
                store,
                &scope,
                &caller_id,
                &owned_ids,
                &proof.redactor,
            )?
        } else {
            store
                .m321_personal_requests_and_blocks(
                    None,
                    &scope,
                    &caller_id,
                    &owned_ids,
                    &proof.redactor,
                )
                .map_err(store_failure)?
        };
        reauthenticate(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        let pending_requests_count = snapshot
            .requests
            .iter()
            .filter(|r| r.status == "pending")
            .count();
        let resolved_count = snapshot
            .requests
            .iter()
            .filter(|r| r.status != "pending")
            .count();
        let resp = PersonalRequestsAndBlocksResponseV1 {
            version: 1,
            principal_id: caller_id,
            summary: PersonalRequestsSummaryCountsV1 {
                blocked_count: snapshot.blocks.len(),
                pending_requests_count,
                resolved_count,
            },
            blocks: snapshot.blocks,
            requests: snapshot.requests,
            evaluated_at: Utc::now().to_rfc3339(),
            read_receipt: snapshot.read_receipt,
        };
        let val = serde_json::to_value(&resp).map_err(|_| invalid_m321_request())?;
        if store.redactor_union(&proof.redactor).value(&val) != val {
            return Err(store_failure(anyhow::anyhow!(
                "personal requests response requires redaction"
            )));
        }
        Ok(Json(resp))
    })
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PersonalEgressRequestInputV1 {
    host: String,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    reason: String,
}

#[derive(Serialize)]
struct PersonalEgressRequestResponseV1 {
    version: u8,
    request_id: String,
    status: String,
    host: String,
    port: u16,
    protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    created_at: String,
    audit_event_id: String,
    audit_hash: String,
}

async fn me_create_egress_request(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<(StatusCode, Json<PersonalEgressRequestResponseV1>)> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();
    let (_, req) = delegated_change_body::<PersonalEgressRequestInputV1>(
        Request::from_parts(parts, body),
        8192,
        invalid_m321_request,
    )
    .await?;

    let host = req.host.trim().to_ascii_lowercase();
    if crate::egress::validate_external_hostname_anti_ssrf(&host).is_err() {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "invalid_or_ssrf_host",
            "Host is invalid or blocked by SSRF policy.",
            "retry",
        ));
    }
    let port = req.port.unwrap_or(443);
    if port == 0 {
        return Err(invalid_m321_request());
    }
    let protocol = req
        .protocol
        .as_deref()
        .map(|p| p.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "https".to_owned());
    if !matches!(protocol.as_str(), "https" | "http" | "tcp") {
        return Err(invalid_m321_request());
    }
    let workspace_id = match req.workspace_id.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control) => {
            Some(s.to_owned())
        }
        Some("") | None => None,
        _ => return Err(invalid_m321_request()),
    };
    let corr_id = correlation_id_from_headers(&headers);
    let reason_raw = req.reason;
    let selected = headers.clone();

    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        let caller_id = canonical_principal_id(scope.principal())?;
        let principal_key = scope.principal().key().map_err(store_failure)?;
        let store = tenant.store.sqlite_api()?;
        let clean_reason = validate_safe_text(&reason_raw, 3, 512, &proof.redactor)?;
        let owner_display_name = if let Some(owned) = &state.owned_human {
            let index = owned_context_source(&state, &proof, &tenant)?;
            owned
                .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
                .unwrap_or_else(|| caller_id.clone())
        } else {
            caller_id.clone()
        };
        let request_id = format!("req_{}", Uuid::new_v4().simple());
        let created_at = Utc::now().to_rfc3339();
        let data = json!({
            "request_id": request_id,
            "host": host,
            "port": port,
            "protocol": protocol,
            "workspace_id": workspace_id,
            "reason": clean_reason,
            "status": "pending",
            "owner_principal_id": caller_id,
            "principal_key": principal_key,
            "owner_display_name": owner_display_name,
            "correlation_id": corr_id,
            "created_at": created_at,
        });
        let receipt = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AnyAuthenticated,
            M321_PERSONAL_EGRESS_REQUEST_KIND,
            data,
            &proof.redactor,
            &context,
        )?;
        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        Ok((
            StatusCode::CREATED,
            Json(PersonalEgressRequestResponseV1 {
                version: 1,
                request_id,
                status: "pending".to_owned(),
                host,
                port,
                protocol,
                workspace_id,
                created_at,
                audit_event_id: receipt.audit_event_id,
                audit_hash: receipt.audit_hash,
            }),
        ))
    })
    .await
}

// ============================================================================
// 6. POST /api/v1/human/emergency/contain (LEV-21 — MFA STEP-UP MANDATORY)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmergencyContainRequestV1 {
    target_kind: String,
    target_id: String,
    reason: String,
    #[serde(default = "default_true")]
    cut_workspace: bool,
    #[serde(default = "default_true")]
    cut_sessions: bool,
    #[serde(default = "default_true")]
    revoke_egress: bool,
    #[serde(default)]
    operation_id: Option<String>,
}

const fn default_true() -> bool {
    true
}

#[derive(Serialize)]
struct EmergencyContainResponseV1 {
    version: u8,
    containment_id: String,
    target_kind: String,
    target_id: String,
    kill_switch_active: bool,
    workspace_cut: bool,
    sessions_cut: bool,
    egress_revoked: bool,
    revoked_permit_count: usize,
    revoked_session_count: usize,
    contained_at: String,
    correlation_id: String,
    audit_event_id: String,
    audit_hash: String,
}

async fn emergency_contain(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<EmergencyContainResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();

    // 1. Pre-body RBAC + MFA Step-Up check (403 non-admin, 428 missing/stale MFA!)
    let preflight_headers = headers.clone();
    let preflight_selected = headers.clone();
    let mfa_verified_at =
        run_human_writer(&state, &proof, Some(&preflight_selected), move |state, proof| {
            let (context, tenant, scope) =
                selected_context_for_writer(&state, &proof, &preflight_headers)?;
            if !M321WriteAuth::AdminEmergencyContain.permits(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "An Administration context with StopSession/Admin authority is required for emergency containment.",
                    "review_permissions",
                ));
            }
            let _ = tenant.store.sqlite_api()?;
            let principal_key = scope.principal().key().map_err(store_failure)?;
            verify_fresh_mfa_step_up(&state, &proof, &context.id, &principal_key, &preflight_headers)
        })
        .await?;

    let (_, req) = delegated_change_body::<EmergencyContainRequestV1>(
        Request::from_parts(parts, body),
        8192,
        invalid_m321_request,
    )
    .await?;

    let target_kind = req.target_kind.trim().to_owned();
    if !matches!(
        target_kind.as_str(),
        "workspace" | "data_workspace" | "session" | "user" | "tenant"
    ) {
        return Err(invalid_m321_request());
    }
    if !(req.cut_workspace || req.cut_sessions || req.revoke_egress) {
        return Err(invalid_m321_request());
    }
    if let Some(op) = req.operation_id.as_deref()
        && Uuid::parse_str(op.trim()).ok().is_none_or(|u| u.is_nil())
    {
        return Err(invalid_m321_request());
    }
    let target_id_raw = req.target_id;
    let reason_raw = req.reason;
    let cut_workspace = req.cut_workspace;
    let cut_sessions = req.cut_sessions;
    let revoke_egress = req.revoke_egress;
    let corr_id = correlation_id_from_headers(&headers);
    let selected = headers.clone();

    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if !M321WriteAuth::AdminEmergencyContain.permits(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An Administration context with StopSession/Admin authority is required for emergency containment.",
                "review_permissions",
            ));
        }
        let store = tenant.store.sqlite_api()?;
        let target_id = validate_safe_text(&target_id_raw, 1, 128, &proof.redactor)?;
        let clean_reason = validate_safe_text(&reason_raw, 5, 512, &proof.redactor)?;
        let actor_id = canonical_principal_id(scope.principal())?;
        let containment_id = format!("contain_{}", Uuid::new_v4().simple());
        let now_ms = Utc::now().timestamp_millis();
        let contained_at = Utc::now().to_rfc3339();

        // Build KillSwitchScope matching target_kind
        let ks_scope = match target_kind.as_str() {
            "tenant" => KillSwitchScope::Tenant {
                tenant_id: tenant.tenant_id.clone(),
            },
            "data_workspace" => {
                if let Ok(dws_id) = Uuid::parse_str(&target_id)
                    && !dws_id.is_nil()
                {
                    KillSwitchScope::DataWorkspace {
                        tenant_id: tenant.tenant_id.clone(),
                        data_workspace_id: dws_id,
                    }
                } else {
                    KillSwitchScope::Subject {
                        tenant_id: tenant.tenant_id.clone(),
                        subject_kind: "data_workspace".to_owned(),
                        subject_key: format!("data_workspace:{target_id}"),
                    }
                }
            }
            "workspace" => KillSwitchScope::Subject {
                tenant_id: tenant.tenant_id.clone(),
                subject_kind: "workspace".to_owned(),
                subject_key: format!("workspace:{target_id}"),
            },
            "session" => KillSwitchScope::WorkerEgress {
                tenant_id: tenant.tenant_id.clone(),
                session_id: target_id.clone(),
                worker_id: target_id.clone(),
            },
            _ => KillSwitchScope::Subject {
                tenant_id: tenant.tenant_id.clone(),
                subject_kind: "user".to_owned(),
                subject_key: format!("principal:{target_id}"),
            },
        };

        let ks_summary = state.guard_v1.kill_switch().activate(KillSwitchRecord {
            revocation_id: containment_id.clone(),
            scope: ks_scope,
            reason: clean_reason.clone(),
            actor_id: actor_id.clone(),
            revoked_at_ms: now_ms,
        });

        // Also cut active egress session binding if requested
        let mut extra_revoked_sessions = 0usize;
        if revoke_egress && target_kind != "session" {
            let egress_ks = state.guard_v1.kill_switch().activate(KillSwitchRecord {
                revocation_id: format!("{containment_id}:egress"),
                scope: KillSwitchScope::WorkerEgress {
                    tenant_id: tenant.tenant_id.clone(),
                    session_id: target_id.clone(),
                    worker_id: target_id.clone(),
                },
                reason: clean_reason.clone(),
                actor_id: actor_id.clone(),
                revoked_at_ms: now_ms,
            });
            extra_revoked_sessions += egress_ks.revoked_session_ids.len();
        }

        // Write consolidated tamper-evident audit entry
        let audit_data = json!({
            "containment_id": containment_id,
            "target_kind": target_kind,
            "target_id": target_id,
            "reason": clean_reason,
            "cut_workspace": cut_workspace,
            "cut_sessions": cut_sessions,
            "revoke_egress": revoke_egress,
            "actor_id": actor_id,
            "mfa_verified_at": mfa_verified_at,
            "correlation_id": corr_id,
            "revoked_permit_count": ks_summary.revoked_permit_ids.len(),
            "revoked_session_count": ks_summary.revoked_session_ids.len() + extra_revoked_sessions,
            "contained_at": contained_at,
        });
        let receipt = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AdminEmergencyContain,
            M321_EMERGENCY_CONTAIN_KIND,
            audit_data,
            &proof.redactor,
            &context,
        )?;

        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        Ok(Json(EmergencyContainResponseV1 {
            version: 1,
            containment_id,
            target_kind,
            target_id,
            kill_switch_active: true,
            workspace_cut: cut_workspace,
            sessions_cut: cut_sessions,
            egress_revoked: revoke_egress,
            revoked_permit_count: ks_summary.revoked_permit_ids.len(),
            revoked_session_count: ks_summary.revoked_session_ids.len() + extra_revoked_sessions,
            contained_at,
            correlation_id: corr_id,
            audit_event_id: receipt.audit_event_id,
            audit_hash: receipt.audit_hash,
        }))
    })
    .await
}

// ============================================================================
// 7. POST /api/v1/human/suite/provision-workspace (LEV-18 / UC-CROSS-047)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SuiteProvisionWorkspaceRequestV1 {
    slug: String,
    display_name: String,
    idp_group: String,
    security_profile: String,
    apps: Vec<String>,
    idempotency_key: String,
}

#[derive(Serialize, Deserialize)]
struct SuiteProvisionAppResultV1 {
    app: String,
    status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resource_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deep_link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

#[derive(Serialize)]
struct SuiteProvisionWorkspaceReceiptV1 {
    version: u8,
    receipt_id: String,
    idempotency_key: String,
    slug: String,
    display_name: String,
    idp_group: String,
    security_profile: String,
    replayed: bool,
    results: Vec<SuiteProvisionAppResultV1>,
    audited_at: String,
    audit_event_id: String,
    audit_hash: String,
}

async fn suite_provision_workspace(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<SuiteProvisionWorkspaceReceiptV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();

    let preflight_headers = headers.clone();
    let preflight_selected = headers.clone();
    run_human_writer(&state, &proof, Some(&preflight_selected), move |state, proof| {
        let (_, tenant, scope) = selected_context_for_writer(&state, &proof, &preflight_headers)?;
        if !has_enterprise_governance_write(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An org-admin Administration context is required to provision a Suite workspace.",
                "review_permissions",
            ));
        }
        let _ = tenant.store.sqlite_api()?;
        Ok(())
    })
    .await?;

    let (_, req) = delegated_change_body::<SuiteProvisionWorkspaceRequestV1>(
        Request::from_parts(parts, body),
        M321_BODY_MAX_BYTES,
        invalid_m321_request,
    )
    .await?;

    let slug = req.slug.trim().to_ascii_lowercase();
    if !valid_slug(&slug) {
        return Err(invalid_m321_request());
    }
    let idempotency_key = Uuid::parse_str(req.idempotency_key.trim())
        .ok()
        .filter(|u| !u.is_nil())
        .map(|u| u.to_string())
        .ok_or_else(invalid_m321_request)?;
    let security_profile = req.security_profile.trim().to_ascii_lowercase();
    if !matches!(security_profile.as_str(), "standard" | "strict" | "airgap") {
        return Err(invalid_m321_request());
    }
    if req.apps.is_empty() || req.apps.len() > 6 {
        return Err(invalid_m321_request());
    }
    let mut apps = Vec::new();
    let mut seen_apps = BTreeSet::new();
    for a in &req.apps {
        let clean = a.trim().to_ascii_lowercase();
        if !matches!(
            clean.as_str(),
            "aifm" | "dam" | "hector" | "ai-guard" | "unleash"
        ) {
            return Err(invalid_m321_request());
        }
        if seen_apps.insert(clean.clone()) {
            apps.push(clean);
        }
    }
    let display_name = validate_safe_text(&req.display_name, 2, 128, &proof.redactor)?;
    let idp_group = validate_safe_text(&req.idp_group, 2, 128, &proof.redactor)?;
    let corr_id = correlation_id_from_headers(&headers);
    let bearer_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    // 1. Check idempotency / existing workspace inside checked transaction first
    let check_headers = headers.clone();
    let check_selected = headers.clone();
    let check_idem = idempotency_key.clone();
    let check_slug = slug.clone();
    let (existing, actor_sub) =
        run_human_writer(&state, &proof, Some(&check_selected), move |state, proof| {
            let (_context, tenant, scope) =
                selected_context_for_writer(&state, &proof, &check_headers)?;
            if !has_enterprise_governance_write(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "An org-admin Administration context is required to provision a Suite workspace.",
                    "review_permissions",
                ));
            }
            let actor_sub = canonical_principal_id(scope.principal())?;
            let store = tenant.store.sqlite_api()?;
            let existing = if let Some(owned) = &state.owned_human {
                let index = owned_context_source(&state, &proof, &tenant)?;
                owned.m321_find_provisioned_workspace(
                    index,
                    store,
                    &scope,
                    &check_idem,
                    &check_slug,
                )?
            } else {
                store
                    .m321_find_provisioned_workspace(None, &scope, &check_idem, &check_slug)
                    .map_err(store_failure)?
            };
            Ok((existing, actor_sub))
        })
        .await?;

    if let Some(prev) = existing {
        if prev.idempotency_key == idempotency_key {
            let results = prev
                .results
                .into_iter()
                .filter_map(|v| serde_json::from_value::<SuiteProvisionAppResultV1>(v).ok())
                .collect();
            return Ok(Json(SuiteProvisionWorkspaceReceiptV1 {
                version: 1,
                receipt_id: prev.receipt_id,
                idempotency_key: prev.idempotency_key,
                slug: prev.slug,
                display_name: prev.display_name,
                idp_group: prev.idp_group,
                security_profile: prev.security_profile,
                replayed: true,
                results,
                audited_at: prev.audited_at,
                audit_event_id: prev.audit_event_id,
                audit_hash: prev.audit_hash,
            }));
        }
        // Slug already provisioned under a different idempotency_key -> return existing per-app statuses honestly
        let prev_by_app: BTreeMap<String, SuiteProvisionAppResultV1> = prev
            .results
            .into_iter()
            .filter_map(|v| serde_json::from_value::<SuiteProvisionAppResultV1>(v).ok())
            .map(|r| (r.app.clone(), r))
            .collect();
        let mut results = Vec::new();
        for app in &apps {
            if let Some(prev_res) = prev_by_app.get(app) {
                let status = if prev_res.status == "created" || prev_res.status == "already_exists"
                {
                    "already_exists".to_owned()
                } else {
                    prev_res.status.clone()
                };
                results.push(SuiteProvisionAppResultV1 {
                    app: app.clone(),
                    status,
                    resource_id: prev_res.resource_id.clone(),
                    deep_link: prev_res.deep_link.clone(),
                    detail: prev_res.detail.clone(),
                });
            } else {
                results.push(SuiteProvisionAppResultV1 {
                    app: app.clone(),
                    status: "skipped".to_owned(),
                    resource_id: None,
                    deep_link: None,
                    detail: Some("peer_not_configured".to_owned()),
                });
            }
        }
        return Ok(Json(SuiteProvisionWorkspaceReceiptV1 {
            version: 1,
            receipt_id: prev.receipt_id,
            idempotency_key,
            slug,
            display_name,
            idp_group,
            security_profile,
            replayed: true,
            results,
            audited_at: prev.audited_at,
            audit_event_id: prev.audit_event_id,
            audit_hash: prev.audit_hash,
        }));
    }

    // 2. Real async HTTP fan-out to configured allowlisted peers (NEVER fabricate "created" without HTTP 2xx)
    let (lane, is_public_demo, allowlist) = load_suite_peer_allowlist();
    let bridge_token = configured_suite_bridge_token();
    let peer_client = build_suite_peer_client();
    let receipt_id = format!("prov_{}", Uuid::new_v4().simple());
    let audited_at = Utc::now().to_rfc3339();
    let mut results = Vec::new();

    for app in &apps {
        if app == "ai-guard" {
            results.push(SuiteProvisionAppResultV1 {
                app: "ai-guard".to_owned(),
                status: "created".to_owned(),
                resource_id: Some(format!("ws-policy:{slug}")),
                deep_link: Some(format!("/workspaces?ws={slug}")),
                detail: None,
            });
            continue;
        }
        let (env_key, peer_path) = match app.as_str() {
            "aifm" => (
                "OVPT_SUITE_AIFM_URL",
                "/api/v1/console/suite/workspaces/provision",
            ),
            "dam" => ("OVPT_SUITE_DAM_URL", "/v1/suite/workspaces/provision"),
            "hector" => ("OVPT_SUITE_HECTOR_URL", "/v1/suite/workspaces/provision"),
            "unleash" => (
                "OVPT_SUITE_UNLEASH_URL",
                "/api/v1/suite/workspaces/provision",
            ),
            _ => ("", ""),
        };
        let configured_peer = std::env::var(env_key)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let Some(raw_peer) = configured_peer else {
            results.push(SuiteProvisionAppResultV1 {
                app: app.clone(),
                status: "skipped".to_owned(),
                resource_id: None,
                deep_link: None,
                detail: Some("peer_not_configured".to_owned()),
            });
            continue;
        };
        let mut target_url =
            match validate_suite_peer_url(&raw_peer, app, &lane, is_public_demo, &allowlist) {
                Ok(u) => u,
                Err(err_code) => {
                    results.push(SuiteProvisionAppResultV1 {
                        app: app.clone(),
                        status: "skipped".to_owned(),
                        resource_id: None,
                        deep_link: None,
                        detail: Some(format!("blocked_ssrf_policy:{err_code}")),
                    });
                    continue;
                }
            };
        let Some(client) = peer_client.as_ref() else {
            results.push(SuiteProvisionAppResultV1 {
                app: app.clone(),
                status: "error".to_owned(),
                resource_id: None,
                deep_link: None,
                detail: Some("peer_client_unavailable".to_owned()),
            });
            continue;
        };
        target_url.set_path(peer_path);
        target_url.set_query(None);
        let mut req_builder = crate::observability::apply_current_correlation(
            client
                .post(target_url)
                .header(header::ACCEPT, "application/json")
                .header(M321_CORRELATION_HEADER, &corr_id)
                .header(M321_SUITE_ACTOR_SUB_HEADER, &actor_sub)
                .json(&json!({
                    "slug": slug,
                    "display_name": display_name,
                    "idp_group": idp_group,
                    "security_profile": security_profile,
                    "apps": [app],
                    "idempotency_key": idempotency_key,
                })),
        );
        if let Some(bt) = &bridge_token {
            req_builder = req_builder.header(M321_SUITE_BRIDGE_TOKEN_HEADER, bt);
        }
        if let Some(auth_val) = &bearer_header {
            req_builder = req_builder.header(header::AUTHORIZATION, auth_val);
        }
        match req_builder.send().await {
            Ok(resp) if resp.status().is_success() => {
                let mut status_out = "created".to_owned();
                let mut res_id: Option<String> = None;
                let mut link: Option<String> = Some(format!("?ws={slug}&from=ai-guard"));
                if let Ok(bytes) = resp.bytes().await
                    && bytes.len() <= SUITE_PEER_MAX_BODY_BYTES
                    && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                {
                    if val.get("already_exists").and_then(Value::as_bool) == Some(true)
                        || val.get("status").and_then(Value::as_str) == Some("already_exists")
                    {
                        status_out = "already_exists".to_owned();
                    }
                    if let Some(id_val) = val
                        .get("resource_id")
                        .or_else(|| val.get("workspace_id"))
                        .or_else(|| val.get("project_id"))
                        .or_else(|| val.get("id"))
                        .or_else(|| val.get("receipt_id"))
                        .and_then(Value::as_str)
                    {
                        res_id = Some(id_val.to_owned());
                    }
                    if let Some(dl) = val.get("deep_link").and_then(Value::as_str) {
                        link = Some(dl.to_owned());
                    }
                }
                results.push(SuiteProvisionAppResultV1 {
                    app: app.clone(),
                    status: status_out,
                    resource_id: res_id.or_else(|| Some(format!("{app}:{slug}"))),
                    deep_link: link,
                    detail: None,
                });
            }
            Ok(resp) => {
                results.push(SuiteProvisionAppResultV1 {
                    app: app.clone(),
                    status: "error".to_owned(),
                    resource_id: None,
                    deep_link: None,
                    detail: Some(format!("http_{}", resp.status().as_u16())),
                });
            }
            Err(_) => {
                results.push(SuiteProvisionAppResultV1 {
                    app: app.clone(),
                    status: "error".to_owned(),
                    resource_id: None,
                    deep_link: None,
                    detail: Some("peer_timeout_or_unreachable".to_owned()),
                });
            }
        }
    }

    // 3. Commit consolidated audited receipt inside checked writer transaction
    let selected = headers.clone();
    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if !has_enterprise_governance_write(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An org-admin Administration context is required to provision a Suite workspace.",
                "review_permissions",
            ));
        }
        let store = tenant.store.sqlite_api()?;
        let stored_payload = StoredProvisionedWorkspaceReceiptV1 {
            receipt_id: receipt_id.clone(),
            idempotency_key: idempotency_key.clone(),
            slug: slug.clone(),
            display_name: display_name.clone(),
            idp_group: idp_group.clone(),
            security_profile: security_profile.clone(),
            apps: apps.clone(),
            results: results
                .iter()
                .map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
                .collect(),
            audited_at: audited_at.clone(),
            audit_event_id: String::new(),
            audit_hash: String::new(),
        };
        let mut data = serde_json::to_value(&stored_payload).map_err(|_| invalid_m321_request())?;
        if let Some(obj) = data.as_object_mut() {
            obj.insert("correlation_id".to_owned(), Value::String(corr_id));
        }
        let receipt = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AdminGovernanceWrite,
            M321_SUITE_PROVISION_WORKSPACE_KIND,
            data,
            &proof.redactor,
            &context,
        )?;

        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        Ok(Json(SuiteProvisionWorkspaceReceiptV1 {
            version: 1,
            receipt_id,
            idempotency_key,
            slug,
            display_name,
            idp_group,
            security_profile,
            replayed: false,
            results,
            audited_at,
            audit_event_id: receipt.audit_event_id,
            audit_hash: receipt.audit_hash,
        }))
    })
    .await
}

// ============================================================================
// 8. GET /api/v1/human/suite/idp-mapping-preview (LEV-18 / UC-CROSS-048)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdpMappingPreviewQuery {
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

#[derive(Serialize)]
struct IdpSuiteRoleProjectionV1 {
    app: String,
    effective_role: String,
    scope: String,
    capabilities: Vec<String>,
}

#[derive(Serialize)]
struct IdpMappingPreviewResponseV1 {
    version: u8,
    idp_groups_only: bool,
    group_prefix: String,
    evaluated_group: String,
    evaluated_role: String,
    resolved_workspace_slug: Option<String>,
    aiguard_capabilities: Vec<String>,
    suite_projections: Vec<IdpSuiteRoleProjectionV1>,
}

async fn suite_idp_mapping_preview(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    query: Result<Query<IdpMappingPreviewQuery>, QueryRejection>,
) -> ApiResult<Json<IdpMappingPreviewResponseV1>> {
    let Query(query) = query.map_err(|_| invalid_m321_request())?;
    let group_raw = query.group.unwrap_or_else(|| "ovpt-ws-finance".to_owned());
    let role_raw = query.role.unwrap_or_else(|| "user".to_owned());
    let selected = headers.clone();

    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, _, scope) = selected_context(&state, &proof, &headers)?;
        if scope.mode() != ContextModeV1::Administration {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An Administration context is required to inspect IdP role mappings.",
                "review_permissions",
            ));
        }
        let group = validate_safe_text(&group_raw, 1, 128, &proof.redactor)?;
        let role = validate_safe_text(&role_raw, 1, 64, &proof.redactor)?.to_ascii_lowercase();
        let group_prefix = "ovpt-ws-".to_owned();
        let resolved_workspace_slug = group
            .strip_prefix(&group_prefix)
            .or_else(|| group.strip_prefix("ws-"))
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| valid_slug(s));

        let caps = super::super::oidc::ovpt_role_capabilities(&role).unwrap_or_default();
        let aiguard_capabilities: Vec<String> = caps
            .iter()
            .filter_map(|c| serde_json::to_value(c).ok())
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();

        let (aifm_role, dam_role, hector_role, unleash_role) = match role.as_str() {
            "org-admin" | "tenant-admin" => ("admin", "admin", "admin", "confined_operator"),
            "auditor" => ("auditor", "viewer", "auditor", "readonly"),
            _ => ("member", "editor", "member", "confined_user"),
        };
        let ws_scope = resolved_workspace_slug
            .clone()
            .unwrap_or_else(|| "organization".to_owned());

        let suite_projections = vec![
            IdpSuiteRoleProjectionV1 {
                app: "ai-guard".to_owned(),
                effective_role: role.clone(),
                scope: ws_scope.clone(),
                capabilities: aiguard_capabilities.clone(),
            },
            IdpSuiteRoleProjectionV1 {
                app: "aifm".to_owned(),
                effective_role: aifm_role.to_owned(),
                scope: ws_scope.clone(),
                capabilities: vec![format!("workspace:{aifm_role}"), "rag:query".to_owned()],
            },
            IdpSuiteRoleProjectionV1 {
                app: "dam".to_owned(),
                effective_role: dam_role.to_owned(),
                scope: ws_scope.clone(),
                capabilities: vec![format!("catalog:{dam_role}"), "idp_groups_only".to_owned()],
            },
            IdpSuiteRoleProjectionV1 {
                app: "hector".to_owned(),
                effective_role: hector_role.to_owned(),
                scope: ws_scope.clone(),
                capabilities: vec![format!("missions:{hector_role}")],
            },
            IdpSuiteRoleProjectionV1 {
                app: "unleash".to_owned(),
                effective_role: unleash_role.to_owned(),
                scope: ws_scope,
                capabilities: vec![
                    "aiguard_confined".to_owned(),
                    format!("studio:{unleash_role}"),
                ],
            },
        ];

        reauthenticate(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        Ok(Json(IdpMappingPreviewResponseV1 {
            version: 1,
            idp_groups_only: true,
            group_prefix,
            evaluated_group: group,
            evaluated_role: role,
            resolved_workspace_slug,
            aiguard_capabilities,
            suite_projections,
        }))
    })
    .await
}

// ============================================================================
// 9. POST /api/v1/human/suite/emergency-revoke (LEV-18 — ADMIN + MFA 428 + CONFIRM_SUBJECT)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SuiteEmergencyRevokeRequestV1 {
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    target_subject: Option<String>,
    confirm_subject: String,
    reason: String,
    #[serde(default)]
    revocation_receipt_id: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default = "default_true")]
    revoke_sessions: bool,
    #[serde(default = "default_true")]
    kill_workspaces: bool,
    #[serde(default = "default_true")]
    revoke_egress: bool,
    #[serde(default = "default_true")]
    keycloak_backchannel: bool,
}

fn resolve_revoke_subject(
    req: &SuiteEmergencyRevokeRequestV1,
    redactor: &Redactor,
) -> ApiResult<String> {
    let sub = req
        .subject
        .as_deref()
        .map(|s| validate_safe_text(s, 2, 256, redactor))
        .transpose()?;
    let target = req
        .target_subject
        .as_deref()
        .map(|s| validate_safe_text(s, 2, 256, redactor))
        .transpose()?;
    match (sub, target) {
        (Some(a), Some(b)) => {
            if a != b {
                return Err(invalid_m321_request());
            }
            Ok(a)
        }
        (Some(a), None) | (None, Some(a)) => Ok(a),
        (None, None) => Err(invalid_m321_request()),
    }
}

#[derive(Serialize)]
struct SuiteEmergencyRevokeAppResultV1 {
    app: String,
    status: String,
    detail: String,
}

#[derive(Serialize)]
struct SuiteEmergencyRevokeReceiptV1 {
    version: u8,
    revocation_receipt_id: String,
    target_subject: String,
    actor_sub: String,
    correlation_id: String,
    audited_at: String,
    audit_event_id: String,
    audit_hash: String,
    results: Vec<SuiteEmergencyRevokeAppResultV1>,
}

async fn suite_emergency_revoke(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<SuiteEmergencyRevokeReceiptV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let headers = parts.headers.clone();

    // Path A: S2S Bridge Token caller (e.g. from ovpt-aifm) — constant-time fail-closed 401
    if let Some(bridge_actor_sub) = verify_suite_bridge_token(&headers, &state.redactor)? {
        let (_, req) = delegated_change_body::<SuiteEmergencyRevokeRequestV1>(
            Request::from_parts(parts, body),
            8192,
            invalid_m321_request,
        )
        .await?;
        let target_subject = resolve_revoke_subject(&req, &state.redactor)?;
        let confirm_subject = validate_safe_text(&req.confirm_subject, 2, 256, &state.redactor)?;
        if confirm_subject != target_subject {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                "confirm_subject_mismatch",
                "Confirmation subject must match target_subject exactly.",
                "retry",
            ));
        }
        let clean_reason = validate_safe_text(&req.reason, 5, 512, &state.redactor)?;
        let corr_id = req
            .correlation_id
            .as_deref()
            .and_then(|c| validate_safe_text(c, 1, 128, &state.redactor).ok())
            .unwrap_or_else(|| correlation_id_from_headers(&headers));
        let receipt_id = req
            .revocation_receipt_id
            .as_deref()
            .and_then(|r| validate_safe_text(r, 4, 128, &state.redactor).ok())
            .unwrap_or_else(|| format!("rev_{}", Uuid::new_v4().simple()));
        let now_ms = Utc::now().timestamp_millis();
        let audited_at = Utc::now().to_rfc3339();
        let mut total_permits = 0usize;
        for tenant in state.tenants.iter() {
            let ks_summary = state.guard_v1.kill_switch().activate(KillSwitchRecord {
                revocation_id: receipt_id.clone(),
                scope: KillSwitchScope::Subject {
                    tenant_id: tenant.tenant_id.clone(),
                    subject_kind: "user".to_owned(),
                    subject_key: format!("principal:{target_subject}"),
                },
                reason: clean_reason.clone(),
                actor_id: bridge_actor_sub.clone(),
                revoked_at_ms: now_ms,
            });
            total_permits += ks_summary.revoked_permit_ids.len();
        }
        let oidc_revoked = if req.revoke_sessions {
            state
                .oidc
                .as_ref()
                .map(|oidc| oidc.revoke_sessions_for_subject(&target_subject))
                .unwrap_or(0)
        } else {
            0
        };
        let local_detail = format!(
            "kill_switch=active; oidc_sessions_revoked={oidc_revoked}; permits_revoked={total_permits}; workspaces_killed={}; egress_revoked={}",
            req.kill_workspaces, req.revoke_egress
        );
        let mut results = vec![SuiteEmergencyRevokeAppResultV1 {
            app: "ai-guard".to_owned(),
            status: "revoked".to_owned(),
            detail: local_detail,
        }];
        if req.keycloak_backchannel {
            let kc_status = if state.oidc.is_some() {
                "queued_backchannel"
            } else {
                "not_configured"
            };
            results.push(SuiteEmergencyRevokeAppResultV1 {
                app: "keycloak".to_owned(),
                status: kc_status.to_owned(),
                detail: if state.oidc.is_some() {
                    "Local OIDC sessions terminated; backchannel logout signal recorded.".to_owned()
                } else {
                    "OIDC provider not enabled on this gateway.".to_owned()
                },
            });
        }
        let tenant = state.tenants.first().ok_or_else(|| {
            failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "no_tenant_configured",
                "No tenant store is available on this gateway.",
                "retry",
            )
        })?;
        let store = tenant.store.sqlite_api()?;
        let mut ev = crate::model::Event::new(M321_SUITE_EMERGENCY_REVOKE_KIND);
        ev.source = "suite_bridge".to_owned();
        ev.data = json!({
            "revocation_receipt_id": receipt_id,
            "target_subject": target_subject,
            "actor_sub": bridge_actor_sub,
            "reason": clean_reason,
            "correlation_id": corr_id,
            "audited_at": audited_at,
            "results": serde_json::to_value(&results).unwrap_or(Value::Null),
        });
        let stored = store.append(ev).map_err(store_failure)?;
        return Ok(Json(SuiteEmergencyRevokeReceiptV1 {
            version: 1,
            revocation_receipt_id: receipt_id,
            target_subject,
            actor_sub: bridge_actor_sub,
            correlation_id: corr_id,
            audited_at,
            audit_event_id: stored.event.id,
            audit_hash: stored.hash,
            results,
        }));
    }

    // Path B: Authenticated human Admin + mandatory fresh MFA Step-Up (428 -> 200)
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;

    // 1. Pre-body Admin RBAC + MFA Step-Up check (403 non-admin, 428 missing/stale MFA!)
    let preflight_headers = headers.clone();
    let preflight_selected = headers.clone();
    let mfa_verified_at =
        run_human_writer(&state, &proof, Some(&preflight_selected), move |state, proof| {
            let (context, tenant, scope) =
                selected_context_for_writer(&state, &proof, &preflight_headers)?;
            if !M321WriteAuth::AdminEmergencyRevoke.permits(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "An org-admin Administration context is required for multi-app emergency revocation.",
                    "review_permissions",
                ));
            }
            let _ = tenant.store.sqlite_api()?;
            let principal_key = scope.principal().key().map_err(store_failure)?;
            verify_fresh_mfa_step_up(&state, &proof, &context.id, &principal_key, &preflight_headers)
        })
        .await?;

    let (_, req) = delegated_change_body::<SuiteEmergencyRevokeRequestV1>(
        Request::from_parts(parts, body),
        8192,
        invalid_m321_request,
    )
    .await?;

    let target_subject = resolve_revoke_subject(&req, &proof.redactor)?;
    let confirm_subject = validate_safe_text(&req.confirm_subject, 2, 256, &proof.redactor)?;
    if confirm_subject != target_subject {
        return Err(failure(
            StatusCode::BAD_REQUEST,
            "confirm_subject_mismatch",
            "Confirmation subject must match target_subject exactly.",
            "retry",
        ));
    }
    let clean_reason = validate_safe_text(&req.reason, 5, 512, &proof.redactor)?;
    let corr_id = req
        .correlation_id
        .as_deref()
        .and_then(|c| validate_safe_text(c, 1, 128, &proof.redactor).ok())
        .unwrap_or_else(|| correlation_id_from_headers(&headers));
    let requested_receipt_id = req
        .revocation_receipt_id
        .as_deref()
        .and_then(|r| validate_safe_text(r, 4, 128, &proof.redactor).ok());
    let bearer_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    // 2. Execute local AI-Guard revocation + audit commit
    let headers_local = headers.clone();
    let selected = headers.clone();
    let target_for_local = target_subject.clone();
    let reason_for_local = clean_reason.clone();
    let corr_for_local = corr_id.clone();
    let revoke_sessions = req.revoke_sessions;
    let kill_workspaces = req.kill_workspaces;
    let revoke_egress = req.revoke_egress;
    let keycloak_backchannel = req.keycloak_backchannel;

    let (receipt_id, actor_sub, audited_at, local_detail) =
        run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
            let (context, tenant, scope) =
                selected_context_for_writer(&state, &proof, &headers_local)?;
            if !M321WriteAuth::AdminEmergencyRevoke.permits(&scope) {
                return Err(failure(
                    StatusCode::FORBIDDEN,
                    "permission_denied",
                    "An org-admin Administration context is required for multi-app emergency revocation.",
                    "review_permissions",
                ));
            }
            let actor_sub = canonical_principal_id(scope.principal())?;
            let receipt_id = requested_receipt_id
                .clone()
                .unwrap_or_else(|| format!("rev_{}", Uuid::new_v4().simple()));
            let now_ms = Utc::now().timestamp_millis();
            let audited_at = Utc::now().to_rfc3339();

            // Activate kill-switch on target_subject (cuts active WS, permits, workspaces)
            let ks_summary = state.guard_v1.kill_switch().activate(KillSwitchRecord {
                revocation_id: receipt_id.clone(),
                scope: KillSwitchScope::Subject {
                    tenant_id: tenant.tenant_id.clone(),
                    subject_kind: "user".to_owned(),
                    subject_key: format!("principal:{target_for_local}"),
                },
                reason: reason_for_local.clone(),
                actor_id: actor_sub.clone(),
                revoked_at_ms: now_ms,
            });
            let oidc_revoked = if revoke_sessions {
                state
                    .oidc
                    .as_ref()
                    .map(|oidc| oidc.revoke_sessions_for_subject(&target_for_local))
                    .unwrap_or(0)
            } else {
                0
            };
            let detail = format!(
                "kill_switch=active; oidc_sessions_revoked={oidc_revoked}; permits_revoked={}; workspaces_killed={kill_workspaces}; egress_revoked={revoke_egress}",
                ks_summary.revoked_permit_ids.len()
            );
            reauthenticate_for_writer(&state, &proof)?;
            context.ensure_valid().map_err(state_failure)?;
            Ok((receipt_id, actor_sub, audited_at, detail))
        })
        .await?;

    // 3. Fanout strictly to server-allowlisted same-lane peers (anti-SSRF, timeout <= 1400ms)
    let (lane, is_public_demo, allowlist) = load_suite_peer_allowlist();
    let bridge_token = configured_suite_bridge_token();
    let mut results = vec![SuiteEmergencyRevokeAppResultV1 {
        app: "ai-guard".to_owned(),
        status: "revoked".to_owned(),
        detail: local_detail,
    }];

    let peer_targets: [(&str, &str, &str); 5] = [
        (
            "aifm",
            "OVPT_SUITE_AIFM_URL",
            "/api/v1/console/suite/emergency-revoke",
        ),
        ("dam", "OVPT_SUITE_DAM_URL", "/v1/suite/emergency-revoke"),
        (
            "hector",
            "OVPT_SUITE_HECTOR_URL",
            "/v1/suite/emergency-revoke",
        ),
        (
            "scribe",
            "OVPT_SUITE_SCRIBE_URL",
            "/api/suite/emergency-revoke",
        ),
        (
            "unleash",
            "OVPT_SUITE_UNLEASH_URL",
            "/api/v1/suite/emergency-revoke",
        ),
    ];

    if let Some(client) = build_suite_peer_client() {
        for (app_id, env_var, path) in peer_targets {
            let configured = std::env::var(env_var)
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            let Some(raw_base) = configured else {
                results.push(SuiteEmergencyRevokeAppResultV1 {
                    app: app_id.to_owned(),
                    status: "skipped".to_owned(),
                    detail: "peer_not_configured".to_owned(),
                });
                continue;
            };
            match validate_suite_peer_url(&raw_base, app_id, &lane, is_public_demo, &allowlist) {
                Ok(mut url) => {
                    url.set_path(path);
                    url.set_query(None);
                    let mut req_builder = crate::observability::apply_current_correlation(
                        client
                            .post(url)
                            .header(header::ACCEPT, "application/json")
                            .header(M321_CORRELATION_HEADER, &corr_id)
                            .header(M321_SUITE_ACTOR_SUB_HEADER, &actor_sub)
                            .json(&json!({
                                "subject": target_subject,
                                "confirm_subject": confirm_subject,
                                "reason": clean_reason,
                                "revocation_receipt_id": receipt_id,
                                "correlation_id": corr_id,
                            })),
                    );
                    if let Some(bt) = &bridge_token {
                        req_builder = req_builder.header(M321_SUITE_BRIDGE_TOKEN_HEADER, bt);
                    }
                    if let Some(auth_val) = &bearer_header {
                        req_builder = req_builder.header(header::AUTHORIZATION, auth_val);
                    }
                    match req_builder.send().await {
                        Ok(resp) if resp.status().is_success() => {
                            results.push(SuiteEmergencyRevokeAppResultV1 {
                                app: app_id.to_owned(),
                                status: "revoked".to_owned(),
                                detail: format!(
                                    "Peer acknowledged revocation (HTTP {}).",
                                    resp.status().as_u16()
                                ),
                            });
                        }
                        Ok(resp) => {
                            results.push(SuiteEmergencyRevokeAppResultV1 {
                                app: app_id.to_owned(),
                                status: "degraded".to_owned(),
                                detail: format!("Peer returned HTTP {}.", resp.status().as_u16()),
                            });
                        }
                        Err(_) => {
                            results.push(SuiteEmergencyRevokeAppResultV1 {
                                app: app_id.to_owned(),
                                status: "degraded".to_owned(),
                                detail: "Peer timed out or was unreachable.".to_owned(),
                            });
                        }
                    }
                }
                Err(err_code) => {
                    results.push(SuiteEmergencyRevokeAppResultV1 {
                        app: app_id.to_owned(),
                        status: "blocked_ssrf_policy".to_owned(),
                        detail: format!("Blocked by server peer allowlist ({err_code})."),
                    });
                }
            }
        }
    }

    if keycloak_backchannel {
        let kc_status = if state.oidc.is_some() {
            "queued_backchannel"
        } else {
            "not_configured"
        };
        results.push(SuiteEmergencyRevokeAppResultV1 {
            app: "keycloak".to_owned(),
            status: kc_status.to_owned(),
            detail: if state.oidc.is_some() {
                "Local OIDC sessions terminated; backchannel logout signal recorded.".to_owned()
            } else {
                "OIDC provider not enabled on this gateway.".to_owned()
            },
        });
    }

    // 4. Commit consolidated tamper-evident audit receipt in SQLite
    let results_json = serde_json::to_value(&results).unwrap_or(Value::Null);
    let receipt_id_audit = receipt_id.clone();
    let target_audit = target_subject.clone();
    let actor_audit = actor_sub.clone();
    let corr_audit = corr_for_local.clone();
    let audited_at_audit = audited_at.clone();
    let headers_audit = headers.clone();
    let selected_audit = headers.clone();

    let audit_receipt = run_human_writer(
        &state,
        &proof,
        Some(&selected_audit),
        move |state, proof| {
            let (context, tenant, scope) =
                selected_context_for_writer(&state, &proof, &headers_audit)?;
            let store = tenant.store.sqlite_api()?;
            let data = json!({
                "revocation_receipt_id": receipt_id_audit,
                "target_subject": target_audit,
                "actor_sub": actor_audit,
                "reason": clean_reason,
                "mfa_verified_at": mfa_verified_at,
                "correlation_id": corr_audit,
                "audited_at": audited_at_audit,
                "results": results_json,
            });
            append_m321_audit(
                &state,
                &proof,
                &tenant,
                store,
                &scope,
                M321WriteAuth::AdminEmergencyRevoke,
                M321_SUITE_EMERGENCY_REVOKE_KIND,
                data,
                &proof.redactor,
                &context,
            )
        },
    )
    .await?;

    Ok(Json(SuiteEmergencyRevokeReceiptV1 {
        version: 1,
        revocation_receipt_id: receipt_id,
        target_subject,
        actor_sub,
        correlation_id: corr_id,
        audited_at,
        audit_event_id: audit_receipt.audit_event_id,
        audit_hash: audit_receipt.audit_hash,
        results,
    }))
}

// ============================================================================
// 10. GET /api/v1/human/admin/usage/export (LEV-21 / LEV-07 / UC-CROSS-032)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageExportQueryV1 {
    #[serde(default)]
    period: Option<String>,
    #[serde(default)]
    from_ts: Option<String>,
    #[serde(default)]
    to_ts: Option<String>,
    #[serde(default)]
    ws: Option<String>,
    #[serde(default)]
    trace: Option<String>,
    #[serde(default)]
    format: Option<String>,
}

fn csv_escape_cell(raw: &str) -> String {
    let safe = if raw.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{raw}")
    } else {
        raw.to_owned()
    };
    if safe.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", safe.replace('"', "\"\""))
    } else {
        safe
    }
}

async fn admin_usage_export(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    query: Result<Query<UsageExportQueryV1>, QueryRejection>,
) -> ApiResult<Response> {
    let Query(query) = query.map_err(|_| invalid_m321_request())?;
    let clean_opt = |raw: &Option<String>, max: usize| -> ApiResult<Option<String>> {
        match raw.as_deref().map(str::trim) {
            None | Some("") => Ok(None),
            Some(s)
                if s.len() <= max
                    && !s.chars().any(|c| {
                        c.is_control() || crate::guard_v1::wire::is_forbidden_bidi_char(c)
                    }) =>
            {
                Ok(Some(s.to_owned()))
            }
            _ => Err(invalid_m321_request()),
        }
    };
    let period = match clean_opt(&query.period, 16)? {
        None => "30d".to_owned(),
        Some(p) if matches!(p.as_str(), "7d" | "30d" | "90d" | "custom") => p,
        _ => return Err(invalid_m321_request()),
    };
    let format = match clean_opt(&query.format, 16)? {
        None => "json".to_owned(),
        Some(f) if matches!(f.as_str(), "json" | "csv") => f,
        _ => return Err(invalid_m321_request()),
    };
    let from_dt = match clean_opt(&query.from_ts, 64)? {
        Some(s) => Some(
            DateTime::parse_from_rfc3339(&s)
                .map_err(|_| invalid_m321_request())?
                .with_timezone(&Utc),
        ),
        None => None,
    };
    let to_dt = match clean_opt(&query.to_ts, 64)? {
        Some(s) => Some(
            DateTime::parse_from_rfc3339(&s)
                .map_err(|_| invalid_m321_request())?
                .with_timezone(&Utc),
        ),
        None => None,
    };
    if let (Some(f), Some(t)) = (from_dt, to_dt)
        && f > t
    {
        return Err(invalid_m321_request());
    }
    let ws_filter = clean_opt(&query.ws, 128)?;
    let trace_filter = clean_opt(&query.trace, 128)?;
    let selected = headers.clone();

    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context(&state, &proof, &headers)?;
        if scope.mode() != ContextModeV1::Administration
            || !scope.has_capability(HumanCapabilityV1::ReadWorkerRegistry)
        {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "ReadWorkerRegistry administration capability is required to export usage.",
                "review_permissions",
            ));
        }
        let store = tenant.store.sqlite_api()?;
        let frame = crate::audit::HumanUsageFrameV1::new(
            &context.id,
            &context.authorization_version,
        )
        .map_err(store_failure)?;
        let mut page = if let Some(owned) = &state.owned_human {
            let source = owned_context_source(&state, &proof, &tenant)?;
            owned.usage(source, store, &scope, &frame, None, 100, &proof.redactor)?
        } else {
            store
                .human_usage(&scope, &frame, None, 100, &proof.redactor)
                .map_err(store_failure)?
        };
        const MAX_EXPORT_PAGES: usize = 500;
        let mut pages_fetched: usize = 1;
        while page.page.has_more && pages_fetched < MAX_EXPORT_PAGES {
            let Some(next_after) = page.after_attempt_id.clone() else {
                break;
            };
            let next_page = if let Some(owned) = &state.owned_human {
                let source = owned_context_source(&state, &proof, &tenant)?;
                owned.usage(
                    source,
                    store,
                    &scope,
                    &frame,
                    Some(next_after.as_str()),
                    100,
                    &proof.redactor,
                )?
            } else {
                store
                    .human_usage(
                        &scope,
                        &frame,
                        Some(next_after.as_str()),
                        100,
                        &proof.redactor,
                    )
                    .map_err(store_failure)?
            };
            if next_page.page.items.is_empty() && !next_page.page.has_more {
                page.page.has_more = false;
                break;
            }
            let progressed = next_page
                .after_attempt_id
                .as_deref()
                .is_some_and(|after| after > next_after.as_str());
            if !progressed {
                page.page.has_more = true;
                break;
            }
            page.page.items.extend(next_page.page.items);
            page.page.has_more = next_page.page.has_more;
            page.after_attempt_id = next_page.after_attempt_id;
            pages_fetched += 1;
        }
        reauthenticate(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;

        let truncated = page.page.has_more;
        let mut filtered_items = page.page.items;
        if let Some(ws) = &ws_filter {
            let ws_l = ws.to_ascii_lowercase();
            filtered_items.retain(|it| {
                it.worker_id.to_ascii_lowercase().contains(&ws_l)
                    || it.attempt_id.to_ascii_lowercase().contains(&ws_l)
                    || it.source.authority_id.to_ascii_lowercase().contains(&ws_l)
                    || format!("{:?}", it.source.runtime_kind)
                        .to_ascii_lowercase()
                        .contains(&ws_l)
            });
        }
        if let Some(trace) = &trace_filter {
            let tr_l = trace.to_ascii_lowercase();
            filtered_items.retain(|it| {
                it.attempt_id.to_ascii_lowercase().contains(&tr_l)
                    || it.worker_id.to_ascii_lowercase().contains(&tr_l)
            });
        }
        let effective_from_dt = from_dt.or_else(|| {
            if to_dt.is_some() {
                return None;
            }
            let days = match period.as_str() {
                "7d" => 7,
                "30d" => 30,
                "90d" => 90,
                _ => return None,
            };
            Some(Utc::now() - chrono::TimeDelta::days(days))
        });
        if effective_from_dt.is_some() || to_dt.is_some() {
            filtered_items.retain(|it| {
                let (Ok(_), Ok(finished)) = (
                    DateTime::parse_from_rfc3339(&it.started_at),
                    DateTime::parse_from_rfc3339(&it.finished_at),
                ) else {
                    return false;
                };
                let utc = finished.with_timezone(&Utc);
                effective_from_dt.is_none_or(|f| utc >= f) && to_dt.is_none_or(|t| utc <= t)
            });
        }

        let exported_at = Utc::now().to_rfc3339();
        let requests_total = filtered_items.len() as u64;
        // Terminal worker allocations are non-billable observations, not blocked guard/egress requests.
        let blocked_count = 0u64;

        if format == "csv" {
            let mut csv = String::from(
                "product,period,workspace,attempt_id,worker_id,runtime_kind,billable,duration_ns,cpu_millicore_nanoseconds,memory_byte_nanoseconds,started_at,finished_at\n",
            );
            for item in &filtered_items {
                let runtime_kind = format!("{:?}", item.source.runtime_kind).to_ascii_lowercase();
                let billable = if item.billable { "true" } else { "false" };
                let cells = [
                    "ai-guard",
                    &period,
                    ws_filter.as_deref().unwrap_or("all"),
                    &item.attempt_id,
                    &item.worker_id,
                    &runtime_kind,
                    billable,
                    &item.duration_ns,
                    &item.cpu_millicore_nanoseconds,
                    &item.memory_byte_nanoseconds,
                    &item.started_at,
                    &item.finished_at,
                ];
                csv.push_str(
                    &cells
                        .iter()
                        .map(|c| csv_escape_cell(c))
                        .collect::<Vec<_>>()
                        .join(","),
                );
                csv.push('\n');
            }
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-store")
                .header(
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"ai-guard-usage-{period}.csv\""),
                );
            if truncated {
                builder = builder.header("x-export-truncated", "true");
            }
            let resp = builder
                .body(Body::from(csv))
                .map_err(|_| invalid_m321_request())?;
            return Ok(resp);
        }

        let payload = json!({
            "product": "ai-guard",
            "period": period,
            "workspace": ws_filter.unwrap_or_else(|| "all".to_owned()),
            "requests_total": requests_total,
            "tokens_total": 0,
            "estimated_cost_eur": null,
            "blocked_count": blocked_count,
            "truncated": truncated,
            "exported_at": exported_at,
            "items": filtered_items,
        });
        Ok((StatusCode::OK, Json(payload)).into_response())
    })
    .await
}

// ============================================================================
// 11. POST /api/v1/human/suite/skills/sync (LEV-18 — AIFM -> AI-Guard receiver)
// ============================================================================

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SuiteSkillsSyncRequestV1 {
    #[serde(default, alias = "skill_id", alias = "id")]
    skill_slug: String,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    source_app: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    tenant_id: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    manifest: Option<Value>,
}

#[derive(Serialize)]
struct SuiteSkillsSyncReceiptV1 {
    version: u8,
    status: String,
    skill_slug: String,
    skill_version: String,
    source_app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    actor_sub: String,
    correlation_id: String,
    synced_at: String,
    audit_event_id: String,
    audit_hash: String,
}

async fn suite_skills_sync(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<SuiteSkillsSyncReceiptV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_m321_request());
    }
    let headers = parts.headers.clone();
    let corr_id = correlation_id_from_headers(&headers);

    // Path A: Service-to-service bridge token (constant-time, fail-closed 401 when header present & invalid/unconfigured)
    if let Some(bridge_actor_sub) = verify_suite_bridge_token(&headers, &state.redactor)? {
        let (_, req) = delegated_change_body::<SuiteSkillsSyncRequestV1>(
            Request::from_parts(parts, body),
            M321_BODY_MAX_BYTES,
            invalid_m321_request,
        )
        .await?;
        let skill_slug = validate_safe_text(&req.skill_slug, 2, 128, &state.redactor)?;
        let skill_version = match req.version.as_deref() {
            Some(v) if !v.trim().is_empty() => validate_safe_text(v, 1, 64, &state.redactor)?,
            _ => "1.0.0".to_owned(),
        };
        let source_app = match req.source_app.as_deref() {
            Some(s) if !s.trim().is_empty() => validate_safe_text(s, 2, 32, &state.redactor)?,
            _ => "aifm".to_owned(),
        };
        let workspace_id = match req.workspace_id.as_deref() {
            Some(w) if !w.trim().is_empty() => {
                Some(validate_safe_text(w, 1, 128, &state.redactor)?)
            }
            _ => None,
        };
        let action = match req.action.as_deref() {
            Some(a) if !a.trim().is_empty() => validate_safe_text(a, 1, 32, &state.redactor)?,
            _ => "sync".to_owned(),
        };
        if let Some(manifest) = &req.manifest
            && state.redactor.value(manifest) != *manifest
        {
            return Err(invalid_m321_request());
        }
        let target_tenant = if let Some(tid) = req
            .tenant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            state
                .tenants
                .iter()
                .find(|t| t.tenant_id == tid)
                .ok_or_else(|| {
                    failure(
                        StatusCode::NOT_FOUND,
                        "tenant_not_found",
                        "Requested tenant was not found on this gateway.",
                        "retry",
                    )
                })?
        } else {
            state.tenants.first().ok_or_else(|| {
                failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "no_tenant_configured",
                    "No tenant store is available on this gateway.",
                    "retry",
                )
            })?
        };
        let store = target_tenant.store.sqlite_api()?;
        let synced_at = Utc::now().to_rfc3339();
        let mut ev = crate::model::Event::new(M321_SUITE_SKILLS_SYNC_KIND);
        ev.source = format!("suite_bridge:{source_app}");
        ev.data = json!({
            "skill_slug": skill_slug,
            "skill_version": skill_version,
            "source_app": source_app,
            "workspace_id": workspace_id,
            "action": action,
            "actor_sub": bridge_actor_sub,
            "correlation_id": corr_id,
            "synced_at": synced_at,
            "manifest_present": req.manifest.is_some(),
        });
        let stored = store.append(ev).map_err(store_failure)?;
        return Ok(Json(SuiteSkillsSyncReceiptV1 {
            version: 1,
            status: "synced".to_owned(),
            skill_slug,
            skill_version,
            source_app,
            workspace_id,
            actor_sub: bridge_actor_sub,
            correlation_id: corr_id,
            synced_at,
            audit_event_id: stored.event.id,
            audit_hash: stored.hash,
        }));
    }

    // Path B: Authenticated Administration human session
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let (_, req) = delegated_change_body::<SuiteSkillsSyncRequestV1>(
        Request::from_parts(parts, body),
        M321_BODY_MAX_BYTES,
        invalid_m321_request,
    )
    .await?;
    let skill_slug = validate_safe_text(&req.skill_slug, 2, 128, &proof.redactor)?;
    let skill_version = match req.version.as_deref() {
        Some(v) if !v.trim().is_empty() => validate_safe_text(v, 1, 64, &proof.redactor)?,
        _ => "1.0.0".to_owned(),
    };
    let source_app = match req.source_app.as_deref() {
        Some(s) if !s.trim().is_empty() => validate_safe_text(s, 2, 32, &proof.redactor)?,
        _ => "aifm".to_owned(),
    };
    let workspace_id = match req.workspace_id.as_deref() {
        Some(w) if !w.trim().is_empty() => Some(validate_safe_text(w, 1, 128, &proof.redactor)?),
        _ => None,
    };
    let action = match req.action.as_deref() {
        Some(a) if !a.trim().is_empty() => validate_safe_text(a, 1, 32, &proof.redactor)?,
        _ => "sync".to_owned(),
    };
    if let Some(manifest) = &req.manifest
        && proof.redactor.value(manifest) != *manifest
    {
        return Err(invalid_m321_request());
    }
    let manifest_present = req.manifest.is_some();
    let selected = headers.clone();

    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        if !has_enterprise_governance_write(&scope) {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "An org-admin Administration context is required to synchronize Suite skills.",
                "review_permissions",
            ));
        }
        let actor_sub = canonical_principal_id(scope.principal())?;
        let store = tenant.store.sqlite_api()?;
        let synced_at = Utc::now().to_rfc3339();
        let data = json!({
            "skill_slug": skill_slug,
            "skill_version": skill_version,
            "source_app": source_app,
            "workspace_id": workspace_id,
            "action": action,
            "actor_sub": actor_sub,
            "correlation_id": corr_id,
            "synced_at": synced_at,
            "manifest_present": manifest_present,
        });
        let receipt = append_m321_audit(
            &state,
            &proof,
            &tenant,
            store,
            &scope,
            M321WriteAuth::AdminGovernanceWrite,
            M321_SUITE_SKILLS_SYNC_KIND,
            data,
            &proof.redactor,
            &context,
        )?;
        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        Ok(Json(SuiteSkillsSyncReceiptV1 {
            version: 1,
            status: "synced".to_owned(),
            skill_slug,
            skill_version,
            source_app,
            workspace_id,
            actor_sub,
            correlation_id: corr_id,
            synced_at,
            audit_event_id: receipt.audit_event_id,
            audit_hash: receipt.audit_hash,
        }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssrf_validator_blocks_ipv4_mapped_ipv6_metadata_and_unroutable() {
        let allow = vec![
            "[::ffff:169.254.169.254]".to_owned(),
            "::ffff:169.254.169.254".to_owned(),
            "::ffff:169.254.0.1".to_owned(),
            "::ffff:0.0.0.0".to_owned(),
            "::ffff:100.64.0.1".to_owned(),
            "169.254.169.254".to_owned(),
            "aifm.dev.k8s.home.arpa".to_owned(),
        ];
        for bad in [
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
            "http://[::ffff:0.0.0.0]/",
            "http://[::ffff:100.64.0.1]/",
            "http://169.254.169.254/latest/meta-data/",
            "http://[fd00:ec2::254]/latest/meta-data/",
            "http://[fe80::1]/",
        ] {
            let err = validate_suite_peer_url(bad, "aifm", "cloud", false, &allow)
                .expect_err(&format!("must reject SSRF metadata/mapped IPv6 URL: {bad}"));
            assert_eq!(err, "ssrf_metadata_or_unroutable_ip", "URL={bad}");
        }
        assert!(
            validate_suite_peer_url(
                "https://aifm.dev.k8s.home.arpa",
                "aifm",
                "cloud",
                false,
                &allow
            )
            .is_ok()
        );
    }
}

#[cfg(test)]
#[path = "m321_suite_workspace_scope_tests.rs"]
mod m321_suite_workspace_scope_tests;
