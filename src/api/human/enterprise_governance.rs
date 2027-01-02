//! Enterprise Governance Admin API routes (UX-26):
//! - `GET   /api/v1/human/admin/providers` (Administration inventory read: auditor & org-admin; 403 for user and scoped openers)
//! - `POST  /api/v1/human/admin/providers` (Administration write: org-admin, audited before effect)
//! - `PATCH /api/v1/human/admin/providers/{provider_id}` (Administration write: org-admin, audited before effect)
//! - `GET   /api/v1/human/admin/models` (Administration inventory read: dynamic c14-gateway discovery + Astra 6.3 + policy)
//! - `GET   /api/v1/human/admin/workspace-policy` (Administration inventory read: auditor & org-admin)
//! - `PUT   /api/v1/human/admin/workspace-policy` (Administration write: org-admin, audited before effect)
//!
//! Security guarantees:
//! - Strict RBAC separation: `user` / `Personal` always receives `403 Forbidden`;
//!   scoped `Administration` contexts (`ApproveLaunch`, `ApproveEgress`, `SettleExecution`
//!   alone) also receive `403` on inventory reads;
//!   read-only `auditor` can read (`can_manage: false`) and receives `403` on all writes.
//!   List responses omit `secret_ref` and `secret_fingerprint` unless the caller can manage.
//! - Write-only secret handling: `api_key_write_only` is zeroized after vault write (`0600`,
//!   `O_NOFOLLOW`), NEVER persisted in SQLite events, NEVER logged, and verified absent
//!   from every serialized JSON response via `Redactor`.
//! - Dynamic model discovery never disables TLS verification, bounds timeouts & response size,
//!   and disables redirects (`Policy::none()`).

use super::*;
use crate::audit::human::enterprise_governance::{
    DEFAULT_ENTERPRISE_MODEL_ID, EnterpriseProviderRecordV1, EnterpriseWorkspacePolicyV1,
    MAX_POLICY_IDLE_SLEEP_SECS, MAX_POLICY_STORAGE_MIB, MIN_POLICY_IDLE_SLEEP_SECS,
    MIN_POLICY_STORAGE_MIB, accepted_enterprise_provider_kind, has_enterprise_governance_read,
    has_enterprise_governance_write,
};
use crate::guard_v1::wire::{check_no_sensitive_text, is_forbidden_bidi_char};
use crate::local_pro::egress::is_forbidden_external_llm_host;
use chrono::Utc;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::path::{Path as FsPath, PathBuf};
use zeroize::Zeroize;

pub(crate) const ADMIN_PROVIDERS_ROUTE: &str = "/human/admin/providers";
pub(crate) const ADMIN_PROVIDER_ITEM_ROUTE: &str = "/human/admin/providers/{provider_id}";
pub(crate) const ADMIN_MODELS_ROUTE: &str = "/human/admin/models";
pub(crate) const ADMIN_WORKSPACE_POLICY_ROUTE: &str = "/human/admin/workspace-policy";

pub(crate) const ENTERPRISE_GOV_BODY_MAX_BYTES: usize = 16 * 1024;
const MAX_MODELS_CATALOG_BYTES: usize = 256 * 1024;
const MODELS_DISCOVERY_LIMIT: usize = 128;
const BUILTIN_C14_PROVIDER_ID: &str = "ovpt-c14-relay";
const DEFAULT_C14_ENDPOINT: &str = "https://engine-v1.ovpt-aifm.svc.cluster.local:8447";

pub(super) const XAI_PROVIDER_KIND: &str = "xai";
pub(super) const XAI_DEFAULT_ENDPOINT: &str = "https://api.x.ai/v1";
pub(super) const XAI_DEFAULT_MODEL: &str = "grok-4.20-non-reasoning";
pub(super) const XAI_SUGGESTED_MODELS: [&str; 5] = [
    "grok-4.20-non-reasoning",
    "grok-4.3",
    "grok-4.5",
    "grok-4.6",
    "grok-4.7",
];
const XAI_MODELS_DISCOVERY_PATH: &str = "/models";

pub(in crate::api) fn is_enterprise_governance_template(template: &str) -> bool {
    matches!(
        template.strip_prefix(super::super::API_PREFIX),
        Some(
            ADMIN_PROVIDERS_ROUTE
                | ADMIN_PROVIDER_ITEM_ROUTE
                | ADMIN_MODELS_ROUTE
                | ADMIN_WORKSPACE_POLICY_ROUTE
        )
    )
}

pub(in crate::api) fn routes() -> Router<GatewayState> {
    Router::new()
        .route(
            ADMIN_PROVIDERS_ROUTE,
            get(list_providers)
                .post(create_provider)
                .layer(axum::extract::DefaultBodyLimit::max(
                    ENTERPRISE_GOV_BODY_MAX_BYTES,
                )),
        )
        .route(
            ADMIN_PROVIDER_ITEM_ROUTE,
            axum::routing::patch(patch_provider).layer(axum::extract::DefaultBodyLimit::max(
                ENTERPRISE_GOV_BODY_MAX_BYTES,
            )),
        )
        .route(ADMIN_MODELS_ROUTE, get(list_models))
        .route(
            ADMIN_WORKSPACE_POLICY_ROUTE,
            get(get_workspace_policy).put(put_workspace_policy).layer(
                axum::extract::DefaultBodyLimit::max(ENTERPRISE_GOV_BODY_MAX_BYTES),
            ),
        )
}

pub(in crate::api) fn valid_provider_id(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && !raw.contains("..")
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(*b, b'-' | b'_' | b'.')
        })
}

pub(in crate::api) fn invalid_enterprise_governance_request() -> (StatusCode, Json<Value>) {
    failure(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "Check the enterprise governance request fields, then try again.",
        "retry",
    )
}

fn require_admin_read(scope: &AuthorizedScopeV1) -> ApiResult<()> {
    if !has_enterprise_governance_read(scope) {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "An Administration context with tenant inventory read authority is required to view enterprise governance settings.",
            "review_permissions",
        ));
    }
    Ok(())
}

fn require_admin_write(scope: &AuthorizedScopeV1) -> ApiResult<()> {
    if !has_enterprise_governance_write(scope) {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "An org-admin Administration context with write authority is required to modify enterprise governance settings.",
            "review_permissions",
        ));
    }
    Ok(())
}

fn validate_safe_text(
    raw: &str,
    max_len: usize,
    redactor: &Redactor,
) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > max_len
        || trimmed
            .chars()
            .any(|c| c.is_control() || is_forbidden_bidi_char(c))
        || check_no_sensitive_text(trimmed, redactor).is_err()
    {
        return Err(invalid_enterprise_governance_request());
    }
    Ok(trimmed.to_owned())
}

fn validate_provider_kind(raw: &str) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if accepted_enterprise_provider_kind(trimmed) {
        Ok(trimmed.to_owned())
    } else {
        Err(invalid_enterprise_governance_request())
    }
}

pub(super) fn endpoint_host(endpoint: &str) -> Option<String> {
    reqwest::Url::parse(endpoint.trim())
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
}

pub(super) fn is_xai_endpoint(endpoint: &str) -> bool {
    endpoint_host(endpoint).is_some_and(|host| host == "api.x.ai" || host == "x.ai")
}

pub(super) fn is_xai_profile(kind: &str, endpoint: &str) -> bool {
    is_xai_endpoint(endpoint)
        && (kind.trim() == XAI_PROVIDER_KIND || kind.trim() == "openai_compatible")
}

fn require_canonical_xai_endpoint(
    kind: &str,
    endpoint: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    if kind.trim() == XAI_PROVIDER_KIND && !is_xai_endpoint(endpoint) {
        Err(invalid_enterprise_governance_request())
    } else {
        Ok(())
    }
}

pub(super) fn xai_api_key_configured() -> bool {
    std::env::var("XAI_API_KEY")
        .ok()
        .is_some_and(|value| !value.trim().is_empty())
}

pub(super) fn airgap_egress_lane_active() -> bool {
    std::env::var("AI_GUARD_EGRESS_LANE")
        .ok()
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("airgap"))
}

pub(super) fn airgap_refuses_xai(kind: &str, endpoint: &str) -> bool {
    airgap_refuses_xai_on_lane(airgap_egress_lane_active(), kind, endpoint)
}

pub(super) fn validate_xai_patch_policy_on_lane(
    airgap: bool,
    enabled: bool,
    kind: &str,
    endpoint: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    require_canonical_xai_endpoint(kind, endpoint)?;
    if enabled && airgap_refuses_xai_on_lane(airgap, kind, endpoint) {
        return Err(invalid_enterprise_governance_request());
    }
    Ok(())
}

pub(super) fn airgap_refuses_xai_on_lane(airgap: bool, kind: &str, endpoint: &str) -> bool {
    airgap
        && (is_xai_profile(kind, endpoint)
            || endpoint_host(endpoint).is_some_and(|host| is_forbidden_external_llm_host(&host)))
}

pub(super) fn xai_models_discovery_url(endpoint: &str) -> Option<String> {
    if !is_xai_endpoint(endpoint) {
        return None;
    }
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    Some(format!("{trimmed}{XAI_MODELS_DISCOVERY_PATH}"))
}

fn default_endpoint_for_kind(kind: &str, endpoint: &str) -> String {
    if kind == XAI_PROVIDER_KIND && endpoint.trim().is_empty() {
        XAI_DEFAULT_ENDPOINT.to_owned()
    } else {
        endpoint.to_owned()
    }
}

fn validate_placement_class(raw: &str) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if matches!(
        trimmed,
        "sovereign_c14" | "internal_inference" | "cloud_external" | "local_confined"
    ) {
        Ok(trimmed.to_owned())
    } else {
        Err(invalid_enterprise_governance_request())
    }
}

fn validate_secret_source(raw: &str) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if matches!(trimmed, "openbao" | "k8s_secret" | "managed_relay") {
        Ok(trimmed.to_owned())
    } else {
        Err(invalid_enterprise_governance_request())
    }
}

fn validate_endpoint_url(raw: &str) -> Result<String, (StatusCode, Json<Value>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || is_forbidden_bidi_char(c))
    {
        return Err(invalid_enterprise_governance_request());
    }
    let parsed =
        reqwest::Url::parse(trimmed).map_err(|_| invalid_enterprise_governance_request())?;
    let host = parsed
        .host_str()
        .ok_or_else(invalid_enterprise_governance_request)?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    let scheme_ok = parsed.scheme() == "https" || (parsed.scheme() == "http" && is_loopback);
    if !scheme_ok
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(invalid_enterprise_governance_request());
    }
    Ok(trimmed.trim_end_matches('/').to_owned())
}

fn validate_optional_secret_ref(
    raw: Option<&str>,
    redactor: &Redactor,
) -> Result<Option<String>, (StatusCode, Json<Value>)> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 256
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || is_forbidden_bidi_char(c))
        || check_no_sensitive_text(trimmed, redactor).is_err()
        || !(trimmed.starts_with("openbao://")
            || trimmed.starts_with("k8s://")
            || trimmed.starts_with("vault://"))
    {
        return Err(invalid_enterprise_governance_request());
    }
    Ok(Some(trimmed.to_owned()))
}

fn validate_write_only_secret(raw: &str) -> Result<(), (StatusCode, Json<Value>)> {
    if raw.len() < 8 || raw.len() > 4096 || raw.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n')
    {
        return Err(invalid_enterprise_governance_request());
    }
    Ok(())
}

fn valid_model_id_token(raw: &str, allow_wildcard: bool) -> bool {
    let trimmed = raw.trim();
    if allow_wildcard && trimmed == "*" {
        return true;
    }
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':' | b'/'))
}

fn provider_secret_fingerprint(tenant_id: &str, provider_id: &str, secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"aiguard:provider-secret:v1:");
    hasher.update(tenant_id.as_bytes());
    hasher.update(b":");
    hasher.update(provider_id.as_bytes());
    hasher.update(b":");
    hasher.update(secret.as_bytes());
    let digest = hasher.finalize();
    format!("sha256:{}", hex::encode(&digest[..8]))
}

fn resolve_vault_root(store: &Store) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("AI_GUARD_PROVIDER_VAULT_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    store.sqlite_dir().map(|dir| dir.join("provider-vault"))
}

fn vault_secret_path(root: &FsPath, tenant_id: &str, provider_id: &str) -> PathBuf {
    let tenant_hash = hex::encode(&Sha256::digest(tenant_id.as_bytes())[..12]);
    root.join(tenant_hash).join(format!("{provider_id}.secret"))
}

fn write_provider_secret_vault(
    root: &FsPath,
    tenant_id: &str,
    provider_id: &str,
    secret: &str,
) -> anyhow::Result<()> {
    let target = vault_secret_path(root, tenant_id, provider_id);
    let parent = target
        .parent()
        .ok_or_else(|| anyhow::anyhow!("vault path missing parent"))?;
    std::fs::create_dir_all(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700))?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
    }
    let tmp = parent.join(format!("{provider_id}.secret.tmp.{}", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(&tmp)?;
    file.write_all(secret.as_bytes())?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, &target)?;
    Ok(())
}

fn remove_provider_secret_vault(root: &FsPath, tenant_id: &str, provider_id: &str) {
    let target = vault_secret_path(root, tenant_id, provider_id);
    let _ = std::fs::remove_file(target);
}

fn read_provider_secret_vault(root: &FsPath, tenant_id: &str, provider_id: &str) -> Option<String> {
    let target = vault_secret_path(root, tenant_id, provider_id);
    let metadata = std::fs::symlink_metadata(&target).ok()?;
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    let secret = std::fs::read_to_string(&target).ok()?;
    let trimmed = secret.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return None;
    }
    Some(trimmed.to_owned())
}

fn builtin_c14_provider() -> EnterpriseProviderRecordV1 {
    let endpoint = std::env::var("AI_GUARD_MODELS_CATALOG_URL")
        .ok()
        .and_then(|raw| reqwest::Url::parse(raw.trim()).ok())
        .map(|u| u.origin().ascii_serialization())
        .filter(|origin| origin != "null")
        .unwrap_or_else(|| DEFAULT_C14_ENDPOINT.to_owned());
    EnterpriseProviderRecordV1 {
        id: BUILTIN_C14_PROVIDER_ID.to_owned(),
        display_name: "OVPT Cloud (C14 Gateway)".to_owned(),
        provider_kind: "aifm_c14_relay".to_owned(),
        endpoint,
        placement_class: "sovereign_c14".to_owned(),
        enabled: true,
        source: "managed_relay".to_owned(),
        secret_status: "configured_in_vault".to_owned(),
        secret_ref: Some("openbao://secret/ovpt/c14-gateway".to_owned()),
        secret_fingerprint: None,
        health: "healthy".to_owned(),
        updated_at: Utc::now().to_rfc3339(),
        updated_by: None,
    }
}

fn merge_with_builtin_providers(
    mut persisted: Vec<EnterpriseProviderRecordV1>,
) -> Vec<EnterpriseProviderRecordV1> {
    let has_builtin = persisted.iter().any(|p| p.id == BUILTIN_C14_PROVIDER_ID);
    if !has_builtin {
        persisted.insert(0, builtin_c14_provider());
    }
    persisted
}

fn strip_provider_secret_metadata(items: &mut [EnterpriseProviderRecordV1]) {
    for item in items {
        item.secret_ref = None;
        item.secret_fingerprint = None;
    }
}

fn compute_provider_health(enabled: bool, secret_status: &str, source: &str) -> String {
    if !enabled {
        return "disabled".to_owned();
    }
    if secret_status == "configured_in_vault" || source == "managed_relay" {
        "healthy".to_owned()
    } else {
        "unconfigured".to_owned()
    }
}

// ============================================================================
// Wire DTOs
// ============================================================================

#[derive(Serialize)]
struct EnterpriseProvidersListResponseV1 {
    version: u8,
    tenant_id: String,
    can_manage: bool,
    evaluated_at: String,
    items: Vec<EnterpriseProviderRecordV1>,
    read_receipt: HumanReadReceiptV1,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateProviderRequestV1 {
    id: String,
    display_name: String,
    provider_kind: String,
    endpoint: String,
    #[serde(default)]
    placement_class: Option<String>,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    secret_ref: Option<String>,
    #[serde(default)]
    api_key_write_only: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PatchProviderRequestV1 {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    provider_kind: Option<String>,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    placement_class: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    secret_ref: Option<String>,
    #[serde(default)]
    api_key_write_only: Option<String>,
    #[serde(default)]
    clear_secret: Option<bool>,
}

#[derive(Serialize)]
struct EnterpriseProviderWriteResponseV1 {
    version: u8,
    provider: EnterpriseProviderRecordV1,
    audit_event_id: String,
    audit_hash: String,
}

#[derive(Debug, Clone, Serialize)]
struct EnterpriseModelItemV1 {
    id: String,
    display_name: String,
    provider: String,
    capabilities: Vec<String>,
    context_window: u32,
    status: String,
    allowed_by_policy: bool,
    is_default: bool,
    /// AUI-3571: `"live_discovered"` vs `"builtin_sovereign"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    model_source: Option<&'static str>,
    /// AUI-3572: true when upstream explicitly declared valid capabilities.
    capabilities_declared: bool,
    /// AUI-3572: true when upstream explicitly declared a valid context_window.
    context_window_declared: bool,
}

#[derive(Serialize)]
struct EnterpriseModelsResponseV1 {
    version: u8,
    source: &'static str,
    fetched_at: String,
    default_model_id: String,
    policy_allowed_model_ids: Vec<String>,
    models: Vec<EnterpriseModelItemV1>,
    read_receipt: HumanReadReceiptV1,
    /// AUI-3571: true when a live catalog merged a built-in sovereign entry not returned by live.
    mixed_with_builtin: bool,
    /// AUI-3573: true when upstream catalog exceeded `discovery_limit` (128).
    truncated: bool,
    discovery_limit: usize,
    total_discovered: usize,
}

#[derive(Serialize)]
struct EnterpriseWorkspacePolicyGetResponseV1 {
    version: u8,
    tenant_id: String,
    can_manage: bool,
    can_sync_skills: bool,
    policy: EnterpriseWorkspacePolicyV1,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_by: Option<String>,
    /// AUI-3566: true when no policy has been saved yet and built-in defaults are returned.
    is_default: bool,
    read_receipt: HumanReadReceiptV1,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PutWorkspacePolicyRequestV1 {
    instance_lifecycle_mode: String,
    default_storage_mib: u32,
    default_idle_sleep_secs: u32,
    allowed_model_ids: Vec<String>,
    #[serde(default = "default_model_id")]
    default_model_id: String,
    #[serde(default = "default_true")]
    aifm_skills_auto_sync: bool,
}

#[derive(Serialize)]
struct EnterpriseWorkspacePolicyWriteResponseV1 {
    version: u8,
    tenant_id: String,
    policy: EnterpriseWorkspacePolicyV1,
    updated_at: String,
    updated_by: String,
    audit_event_id: String,
    audit_hash: String,
}

fn default_true() -> bool {
    true
}

fn default_model_id() -> String {
    DEFAULT_ENTERPRISE_MODEL_ID.to_owned()
}

// ============================================================================
// Handlers — Providers
// ============================================================================

async fn list_providers(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<EnterpriseProvidersListResponseV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let selected = headers.clone();
    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context(&state, &proof, &headers)?;
        require_admin_read(&scope)?;
        let owned = state
            .owned_human
            .as_ref()
            .ok_or_else(human_sources::unavailable)?;
        let index = owned_context_source(&state, &proof, &tenant)?;
        let store = tenant.store.sqlite_api()?;
        let snapshot =
            owned.enterprise_providers_snapshot(index, store, &scope, &proof.redactor)?;
        reauthenticate(&state, &proof)?;
        let (current, _, _) = selected_context(&state, &proof, &headers)?;
        if current.id != context.id
            || current.authorization_version != context.authorization_version
        {
            return Err(context_failure("context_revoked"));
        }
        current.ensure_valid().map_err(state_failure)?;
        let can_manage = snapshot.can_manage;
        let mut items = merge_with_builtin_providers(snapshot.items);
        if !can_manage {
            strip_provider_secret_metadata(&mut items);
        }
        let body = EnterpriseProvidersListResponseV1 {
            version: 1,
            tenant_id: snapshot.tenant_id,
            can_manage,
            evaluated_at: Utc::now().to_rfc3339(),
            items,
            read_receipt: snapshot.read_receipt,
        };
        let value =
            serde_json::to_value(&body).map_err(|_| invalid_enterprise_governance_request())?;
        if store.redactor_union(&proof.redactor).value(&value) != value {
            return Err(store_failure(anyhow::anyhow!(
                "enterprise providers list requires redaction"
            )));
        }
        Ok(Json(body))
    })
    .await
}

async fn preflight_admin_write(
    state: &GatewayState,
    proof: &VerifiedHuman,
    headers: &HeaderMap,
) -> ApiResult<()> {
    let preflight_selected = headers.clone();
    let preflight_headers = headers.clone();
    run_human_writer(
        state,
        proof,
        Some(&preflight_selected),
        move |state, proof| {
            let (_, tenant, scope) =
                selected_context_for_writer(&state, &proof, &preflight_headers)?;
            require_admin_write(&scope)?;
            let store = tenant.store.sqlite_api()?;
            let owned = state
                .owned_human
                .as_ref()
                .ok_or_else(human_sources::unavailable)?;
            let source = owned_context_source(&state, &proof, &tenant)?;
            owned.verify_business_writer_generation(source, store)?;
            Ok(())
        },
    )
    .await
}

async fn create_provider(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<(StatusCode, Json<EnterpriseProviderWriteResponseV1>)> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();
    preflight_admin_write(&state, &proof, &headers).await?;

    let (_, mut req) = delegated_change_body::<CreateProviderRequestV1>(
        Request::from_parts(parts, body),
        ENTERPRISE_GOV_BODY_MAX_BYTES,
        invalid_enterprise_governance_request,
    )
    .await?;

    let id = req.id.trim().to_owned();
    if !valid_provider_id(&id) {
        return Err(invalid_enterprise_governance_request());
    }
    let display_name = validate_safe_text(&req.display_name, 128, &proof.redactor)?;
    let provider_kind = validate_provider_kind(&req.provider_kind)?;
    let endpoint =
        validate_endpoint_url(&default_endpoint_for_kind(&provider_kind, &req.endpoint))?;
    require_canonical_xai_endpoint(&provider_kind, &endpoint)?;
    if airgap_refuses_xai(&provider_kind, &endpoint) {
        return Err(invalid_enterprise_governance_request());
    }
    let placement_class = match req.placement_class.as_deref() {
        Some(raw) => validate_placement_class(raw)?,
        None if provider_kind == "aifm_c14_relay" => "sovereign_c14".to_owned(),
        None if provider_kind == "local_openai" => "internal_inference".to_owned(),
        None if provider_kind == XAI_PROVIDER_KIND => "cloud_external".to_owned(),
        None => "cloud_external".to_owned(),
    };
    let secret_ref = validate_optional_secret_ref(req.secret_ref.as_deref(), &proof.redactor)?;
    let mut secret_value = req.api_key_write_only.take().filter(|s| !s.is_empty());
    if let Some(secret) = secret_value.as_deref() {
        validate_write_only_secret(secret)?;
    }
    let source = match req.source.as_deref() {
        Some(raw) => validate_secret_source(raw)?,
        None => {
            if secret_ref
                .as_deref()
                .is_some_and(|r| r.starts_with("k8s://"))
            {
                "k8s_secret".to_owned()
            } else if provider_kind == "aifm_c14_relay" && secret_value.is_none() {
                "managed_relay".to_owned()
            } else {
                "openbao".to_owned()
            }
        }
    };
    let enabled = req.enabled;
    let selected = headers.clone();
    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        require_admin_write(&scope)?;
        let store = tenant.store.sqlite_api()?;
        let owned = state
            .owned_human
            .as_ref()
            .ok_or_else(human_sources::unavailable)?;
        let index = owned_context_source(&state, &proof, &tenant)?;
        let actor_display_name = owned
            .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
            .unwrap_or_else(|| "Administrator".to_owned());

        let extra_redactor = match secret_value.as_ref() {
            Some(secret) => proof.redactor.union(&Redactor::new(vec![secret.clone()])),
            None => proof.redactor.clone(),
        };
        let (secret_status, secret_fingerprint) = if let Some(secret) = secret_value.as_deref() {
            (
                "configured_in_vault".to_owned(),
                Some(provider_secret_fingerprint(&tenant.tenant_id, &id, secret)),
            )
        } else if secret_ref.is_some() || source == "managed_relay" {
            ("configured_in_vault".to_owned(), None)
        } else {
            ("missing".to_owned(), None)
        };
        let health = compute_provider_health(enabled, &secret_status, &source);
        let record = EnterpriseProviderRecordV1 {
            id: id.clone(),
            display_name,
            provider_kind,
            endpoint,
            placement_class,
            enabled,
            source,
            secret_status,
            secret_ref,
            secret_fingerprint,
            health,
            updated_at: Utc::now().to_rfc3339(),
            updated_by: Some(actor_display_name),
        };
        // Audit BEFORE effect: commit durable hash-chained event before writing vault file.
        let stored = owned.enterprise_upsert_provider(
            index,
            store,
            &scope,
            record,
            true,
            false,
            &extra_redactor,
            || session_still_authorized(&state, &proof, &context),
        )?;
        if let Some(mut secret) = secret_value.take() {
            let vault_res = resolve_vault_root(store)
                .ok_or_else(|| anyhow::anyhow!("provider vault directory unavailable"))
                .and_then(|root| {
                    write_provider_secret_vault(&root, &tenant.tenant_id, &id, &secret)
                });
            secret.zeroize();
            vault_res.map_err(store_failure)?;
        }
        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        let response = EnterpriseProviderWriteResponseV1 {
            version: 1,
            provider: stored.provider,
            audit_event_id: stored.audit_event_id,
            audit_hash: stored.audit_hash,
        };
        let value =
            serde_json::to_value(&response).map_err(|_| invalid_enterprise_governance_request())?;
        if store.redactor_union(&extra_redactor).value(&value) != value {
            return Err(store_failure(anyhow::anyhow!(
                "enterprise provider write response requires redaction"
            )));
        }
        Ok((StatusCode::CREATED, Json(response)))
    })
    .await
}

async fn patch_provider(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<EnterpriseProviderWriteResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let path: Result<Path<String>, _> = Path::from_request_parts(&mut parts, &state).await;
    let headers = parts.headers.clone();
    preflight_admin_write(&state, &proof, &headers).await?;

    let Path(provider_id_raw) = path.map_err(|_| invalid_enterprise_governance_request())?;
    let provider_id = provider_id_raw.trim().to_owned();
    if !valid_provider_id(&provider_id) {
        return Err(invalid_enterprise_governance_request());
    }

    let (_, mut req) = delegated_change_body::<PatchProviderRequestV1>(
        Request::from_parts(parts, body),
        ENTERPRISE_GOV_BODY_MAX_BYTES,
        invalid_enterprise_governance_request,
    )
    .await?;

    let next_display_name = req
        .display_name
        .as_deref()
        .map(|s| validate_safe_text(s, 128, &proof.redactor))
        .transpose()?;
    let next_kind = req
        .provider_kind
        .as_deref()
        .map(validate_provider_kind)
        .transpose()?;
    let next_endpoint = req
        .endpoint
        .as_deref()
        .map(validate_endpoint_url)
        .transpose()?;
    let next_placement = req
        .placement_class
        .as_deref()
        .map(validate_placement_class)
        .transpose()?;
    let next_source = req
        .source
        .as_deref()
        .map(validate_secret_source)
        .transpose()?;
    let next_secret_ref = if req.secret_ref.is_some() {
        Some(validate_optional_secret_ref(
            req.secret_ref.as_deref(),
            &proof.redactor,
        )?)
    } else {
        None
    };
    let mut secret_value = req.api_key_write_only.take().filter(|s| !s.is_empty());
    if let Some(secret) = secret_value.as_deref() {
        validate_write_only_secret(secret)?;
    }
    let clear_secret = req.clear_secret.unwrap_or(false);
    if clear_secret && secret_value.is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let next_enabled = req.enabled;
    let selected = headers.clone();
    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        require_admin_write(&scope)?;
        let store = tenant.store.sqlite_api()?;
        let owned = state
            .owned_human
            .as_ref()
            .ok_or_else(human_sources::unavailable)?;
        let index = owned_context_source(&state, &proof, &tenant)?;
        let current_snapshot =
            owned.enterprise_providers_snapshot(index, store, &scope, &proof.redactor)?;
        let is_persisted = current_snapshot.items.iter().any(|p| p.id == provider_id);
        let existing = merge_with_builtin_providers(current_snapshot.items)
            .into_iter()
            .find(|item| item.id == provider_id);
        let Some(mut record) = existing else {
            return Err(failure(
                StatusCode::NOT_FOUND,
                "not_found",
                "Configured AI provider was not found.",
                "none",
            ));
        };
        if let Some(name) = next_display_name {
            record.display_name = name;
        }
        if let Some(kind) = next_kind {
            record.provider_kind = kind;
        }
        if let Some(ep) = next_endpoint {
            record.endpoint = ep;
        }
        if let Some(pc) = next_placement {
            record.placement_class = pc;
        }
        if let Some(enabled) = next_enabled {
            record.enabled = enabled;
        }
        validate_xai_patch_policy_on_lane(
            airgap_egress_lane_active(),
            record.enabled,
            &record.provider_kind,
            &record.endpoint,
        )?;
        if let Some(src) = next_source {
            record.source = src;
        }
        if let Some(sref) = next_secret_ref {
            record.secret_ref = sref;
        }
        let extra_redactor = match secret_value.as_ref() {
            Some(secret) => proof.redactor.union(&Redactor::new(vec![secret.clone()])),
            None => proof.redactor.clone(),
        };
        if let Some(secret) = secret_value.as_deref() {
            record.secret_status = "configured_in_vault".to_owned();
            record.secret_fingerprint = Some(provider_secret_fingerprint(
                &tenant.tenant_id,
                &provider_id,
                secret,
            ));
        } else if clear_secret {
            record.secret_fingerprint = None;
            record.secret_ref = None;
            record.secret_status = if record.source == "managed_relay" {
                "configured_in_vault".to_owned()
            } else {
                "missing".to_owned()
            };
        } else if record.secret_ref.is_some() || record.source == "managed_relay" {
            record.secret_status = "configured_in_vault".to_owned();
        }
        record.health =
            compute_provider_health(record.enabled, &record.secret_status, &record.source);
        let actor_display_name = owned
            .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
            .unwrap_or_else(|| "Administrator".to_owned());
        record.updated_at = Utc::now().to_rfc3339();
        record.updated_by = Some(actor_display_name);

        let stored = owned.enterprise_upsert_provider(
            index,
            store,
            &scope,
            record,
            false,
            is_persisted,
            &extra_redactor,
            || session_still_authorized(&state, &proof, &context),
        )?;
        if let Some(mut secret) = secret_value.take() {
            let vault_res = resolve_vault_root(store)
                .ok_or_else(|| anyhow::anyhow!("provider vault directory unavailable"))
                .and_then(|root| {
                    write_provider_secret_vault(&root, &tenant.tenant_id, &provider_id, &secret)
                });
            secret.zeroize();
            vault_res.map_err(store_failure)?;
        } else if clear_secret && let Some(root) = resolve_vault_root(store) {
            remove_provider_secret_vault(&root, &tenant.tenant_id, &provider_id);
        }
        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        let response = EnterpriseProviderWriteResponseV1 {
            version: 1,
            provider: stored.provider,
            audit_event_id: stored.audit_event_id,
            audit_hash: stored.audit_hash,
        };
        let value =
            serde_json::to_value(&response).map_err(|_| invalid_enterprise_governance_request())?;
        if store.redactor_union(&extra_redactor).value(&value) != value {
            return Err(store_failure(anyhow::anyhow!(
                "enterprise provider patch response requires redaction"
            )));
        }
        Ok(Json(response))
    })
    .await
}

// ============================================================================
// Handlers — Dynamic Models Discovery
// ============================================================================

#[derive(Debug, Clone)]
struct DiscoveredModelEntry {
    id: String,
    display_name: String,
    provider: String,
    provider_declared: bool,
    capabilities: Vec<String>,
    context_window: u32,
    status: String,
    model_source: &'static str,
    capabilities_declared: bool,
    context_window_declared: bool,
}

#[derive(Debug, Clone)]
struct ParsedModelsCatalog {
    entries: Vec<DiscoveredModelEntry>,
    total_discovered: usize,
    truncated: bool,
}

fn suggested_xai_models_catalog() -> Vec<DiscoveredModelEntry> {
    debug_assert_eq!(XAI_SUGGESTED_MODELS[0], XAI_DEFAULT_MODEL);
    XAI_SUGGESTED_MODELS
        .iter()
        .map(|id| DiscoveredModelEntry {
            id: (*id).to_owned(),
            display_name: (*id).to_owned(),
            provider: "xAI (Grok)".to_owned(),
            provider_declared: true,
            capabilities: vec!["text".into(), "streaming".into(), "tools".into()],
            context_window: 200_000,
            status: "active".to_owned(),
            model_source: "builtin_sovereign",
            capabilities_declared: false,
            context_window_declared: false,
        })
        .collect()
}

fn sovereign_active_models_catalog() -> Vec<DiscoveredModelEntry> {
    vec![DiscoveredModelEntry {
        id: DEFAULT_ENTERPRISE_MODEL_ID.to_owned(),
        display_name: "Astra 6.3".to_owned(),
        provider: "OVPT Cloud (C14)".to_owned(),
        provider_declared: true,
        capabilities: vec![
            "text".into(),
            "streaming".into(),
            "tools".into(),
            "reasoning".into(),
            "vision".into(),
        ],
        context_window: 200_000,
        status: "active".to_owned(),
        model_source: "builtin_sovereign",
        capabilities_declared: true,
        context_window_declared: true,
    }]
}

fn build_models_http_client() -> Option<reqwest::Client> {
    crate::tls::ensure_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .no_proxy();
    if let Ok(ca_path) = std::env::var("AI_GUARD_MODELS_CATALOG_CA_FILE") {
        let trimmed = ca_path.trim();
        if !trimmed.is_empty()
            && let Ok(pem) = std::fs::read(trimmed)
            && let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem)
        {
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
    }
    builder.build().ok()
}

fn parse_discovered_models_payload(payload: &Value) -> ParsedModelsCatalog {
    let mut out = Vec::new();
    let entries = payload
        .get("models")
        .and_then(Value::as_array)
        .or_else(|| payload.get("data").and_then(Value::as_array));
    let Some(entries) = entries else {
        return ParsedModelsCatalog {
            entries: out,
            total_discovered: 0,
            truncated: false,
        };
    };
    let mut seen_ids = std::collections::HashSet::new();
    let mut total_discovered = 0usize;
    let mut truncated = false;
    for item in entries {
        let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| valid_model_id_token(id, false))
        else {
            continue;
        };
        if !seen_ids.insert(id.to_ascii_lowercase()) {
            continue;
        }
        total_discovered += 1;
        if out.len() >= MODELS_DISCOVERY_LIMIT {
            truncated = true;
            continue;
        }
        let display_name = item
            .get("display_name")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if id.eq_ignore_ascii_case(DEFAULT_ENTERPRISE_MODEL_ID) {
                    "Astra 6.3".to_owned()
                } else {
                    id.to_owned()
                }
            });
        let declared_provider = item
            .get("provider")
            .or_else(|| item.get("owned_by"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            .map(str::to_owned);
        let provider_declared = declared_provider.is_some();
        let provider = declared_provider.unwrap_or_else(|| "OVPT Cloud (C14)".to_owned());
        let declared_capabilities = item
            .get("capabilities")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|c| !c.is_empty() && c.len() <= 32 && c.is_ascii())
                    .map(str::to_owned)
                    .take(16)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());
        let capabilities_declared = declared_capabilities.is_some();
        let capabilities = declared_capabilities
            .unwrap_or_else(|| vec!["text".into(), "streaming".into(), "tools".into()]);
        let declared_context_window = item
            .get("context_window")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v >= 1024);
        let context_window_declared = declared_context_window.is_some();
        let context_window = declared_context_window.unwrap_or(200_000);
        let status = match item
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => "active",
            Some(s) if s.eq_ignore_ascii_case("active") => "active",
            Some(s) if s.eq_ignore_ascii_case("deprecated") => "deprecated",
            Some(s) if s.eq_ignore_ascii_case("preview") => "preview",
            Some(_) => "inactive",
        }
        .to_owned();
        out.push(DiscoveredModelEntry {
            id: id.to_owned(),
            display_name,
            provider,
            provider_declared,
            capabilities,
            context_window,
            status,
            model_source: "live_discovered",
            capabilities_declared,
            context_window_declared,
        });
    }
    ParsedModelsCatalog {
        entries: out,
        total_discovered,
        truncated,
    }
}

async fn fetch_models_catalog_from_url(
    raw_url: &str,
    bearer: Option<&str>,
) -> Option<ParsedModelsCatalog> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !(parsed.scheme() == "https" || (parsed.scheme() == "http" && is_loopback))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    if airgap_egress_lane_active() && is_forbidden_external_llm_host(host) {
        return None;
    }
    let client = build_models_http_client()?;
    let mut request = client
        .get(parsed)
        .header(header::ACCEPT, "application/json");
    if let Some(token) = bearer.filter(|value| !value.is_empty()) {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let mut resp = crate::observability::apply_current_correlation(request)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if bytes.len().saturating_add(chunk.len()) > MAX_MODELS_CATALOG_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let catalog = parse_discovered_models_payload(&value);
    (!catalog.entries.is_empty()).then_some(catalog)
}

async fn fetch_live_models_catalog() -> Option<ParsedModelsCatalog> {
    let raw_url = std::env::var("AI_GUARD_MODELS_CATALOG_URL").ok()?;
    fetch_models_catalog_from_url(&raw_url, None).await
}

async fn list_models(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<EnterpriseModelsResponseV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    // Step 1: Authorize Administration read + load tenant workspace policy & durable read receipt.
    let selected = headers.clone();
    let headers_for_read = headers.clone();
    let (context_id, context_version, policy, read_receipt, redactor, xai_discovery) =
        run_human(&state, &proof, Some(&selected), move |state, proof| {
            let (context, tenant, scope) = selected_context(&state, &proof, &headers_for_read)?;
            require_admin_read(&scope)?;
            let owned = state
                .owned_human
                .as_ref()
                .ok_or_else(human_sources::unavailable)?;
            let index = owned_context_source(&state, &proof, &tenant)?;
            let store = tenant.store.sqlite_api()?;
            let snapshot = owned.enterprise_workspace_policy_snapshot(
                index,
                store,
                &scope,
                &proof.redactor,
            )?;
            let providers =
                owned.enterprise_providers_snapshot(index, store, &scope, &proof.redactor)?;
            let xai_provider = providers.items.iter().find(|provider| {
                provider.enabled && is_xai_profile(&provider.provider_kind, &provider.endpoint)
            });
            let xai_discovery = if airgap_egress_lane_active() {
                None
            } else {
                xai_provider.map(|provider| {
                    let secret = resolve_vault_root(store).and_then(|root| {
                        read_provider_secret_vault(&root, &tenant.tenant_id, &provider.id)
                    });
                    (provider.endpoint.clone(), secret)
                })
            };
            Ok((
                context.id.clone(),
                context.authorization_version.clone(),
                snapshot.policy,
                snapshot.read_receipt,
                store.redactor_union(&proof.redactor),
                xai_discovery,
            ))
        })
        .await?;

    // Step 2: Live bounded discovery from c14-gateway / configured catalog URL (TLS strict).
    let live = fetch_live_models_catalog().await;
    let xai_configured = xai_discovery.is_some();
    let mut xai_live = None;
    if let Some((endpoint, mut secret)) = xai_discovery {
        if let Some(url) = xai_models_discovery_url(&endpoint) {
            xai_live = fetch_models_catalog_from_url(&url, secret.as_deref()).await;
        }
        if let Some(value) = secret.as_mut() {
            value.zeroize();
        }
    }
    let (source, has_live, truncated, omitted_discovered) = match (&live, &xai_live) {
        (Some(c14), Some(xai)) => (
            "c14_gateway_live",
            true,
            c14.truncated || xai.truncated,
            c14.total_discovered
                .saturating_sub(c14.entries.len())
                .saturating_add(xai.total_discovered.saturating_sub(xai.entries.len())),
        ),
        (Some(catalog), None) => (
            "c14_gateway_live",
            true,
            catalog.truncated,
            catalog
                .total_discovered
                .saturating_sub(catalog.entries.len()),
        ),
        (None, Some(catalog)) => (
            "xai_gateway_live",
            true,
            catalog.truncated,
            catalog
                .total_discovered
                .saturating_sub(catalog.entries.len()),
        ),
        (None, None) => ("sovereign_catalog_fallback", false, false, 0),
    };
    let mut merged: BTreeMap<String, DiscoveredModelEntry> = BTreeMap::new();
    for entry in sovereign_active_models_catalog() {
        merged.insert(entry.id.to_ascii_lowercase(), entry);
    }
    if xai_configured {
        for entry in suggested_xai_models_catalog() {
            merged.entry(entry.id.to_ascii_lowercase()).or_insert(entry);
        }
    }
    if let Some(live_catalog) = live {
        for entry in live_catalog.entries {
            merged.insert(entry.id.to_ascii_lowercase(), entry);
        }
    }
    if let Some(live_catalog) = xai_live {
        for mut entry in live_catalog.entries {
            if !entry.provider_declared {
                entry.provider = "xAI (Grok)".to_owned();
            }
            merged.insert(entry.id.to_ascii_lowercase(), entry);
        }
    }
    let live_kept_count = merged
        .values()
        .filter(|entry| entry.model_source == "live_discovered")
        .count();
    let total_discovered = live_kept_count.saturating_add(omitted_discovered);
    let mixed_with_builtin = has_live
        && merged
            .values()
            .any(|entry| entry.model_source == "builtin_sovereign");

    // Step 3: Re-verify context before publishing.
    let selected_after = headers.clone();
    run_human(
        &state,
        &proof,
        Some(&selected_after),
        move |state, proof| {
            reauthenticate(&state, &proof)?;
            let (current, _, scope) = selected_context(&state, &proof, &headers)?;
            require_admin_read(&scope)?;
            if current.id != context_id || current.authorization_version != context_version {
                return Err(context_failure("context_revoked"));
            }
            current.ensure_valid().map_err(state_failure)?;
            Ok(())
        },
    )
    .await?;

    let mut models: Vec<EnterpriseModelItemV1> = merged
        .into_values()
        .map(|entry| EnterpriseModelItemV1 {
            allowed_by_policy: policy.allows_model(&entry.id),
            is_default: entry.id.eq_ignore_ascii_case(&policy.default_model_id),
            id: entry.id,
            display_name: entry.display_name,
            provider: entry.provider,
            capabilities: entry.capabilities,
            context_window: entry.context_window,
            status: entry.status,
            model_source: Some(entry.model_source),
            capabilities_declared: entry.capabilities_declared,
            context_window_declared: entry.context_window_declared,
        })
        .collect();
    models.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });

    let body = EnterpriseModelsResponseV1 {
        version: 1,
        source,
        fetched_at: Utc::now().to_rfc3339(),
        default_model_id: policy.default_model_id,
        policy_allowed_model_ids: policy.allowed_model_ids,
        models,
        read_receipt,
        mixed_with_builtin,
        truncated,
        discovery_limit: MODELS_DISCOVERY_LIMIT,
        total_discovered,
    };
    let value = serde_json::to_value(&body).map_err(|_| invalid_enterprise_governance_request())?;
    if redactor.value(&value) != value {
        return Err(store_failure(anyhow::anyhow!(
            "enterprise models list requires redaction"
        )));
    }
    Ok(Json(body))
}

// ============================================================================
// Handlers — Workspace Policy
// ============================================================================

async fn get_workspace_policy(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<EnterpriseWorkspacePolicyGetResponseV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let selected = headers.clone();
    run_human(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context(&state, &proof, &headers)?;
        require_admin_read(&scope)?;
        let owned = state
            .owned_human
            .as_ref()
            .ok_or_else(human_sources::unavailable)?;
        let index = owned_context_source(&state, &proof, &tenant)?;
        let store = tenant.store.sqlite_api()?;
        let snapshot =
            owned.enterprise_workspace_policy_snapshot(index, store, &scope, &proof.redactor)?;
        reauthenticate(&state, &proof)?;
        let (current, _, _) = selected_context(&state, &proof, &headers)?;
        if current.id != context.id
            || current.authorization_version != context.authorization_version
        {
            return Err(context_failure("context_revoked"));
        }
        current.ensure_valid().map_err(state_failure)?;
        let can_sync_skills = has_enterprise_governance_write(&scope);
        let body = EnterpriseWorkspacePolicyGetResponseV1 {
            version: 1,
            tenant_id: snapshot.tenant_id,
            can_manage: snapshot.can_manage,
            can_sync_skills,
            policy: snapshot.policy,
            updated_at: snapshot.updated_at,
            is_default: snapshot.updated_by.is_none(),
            updated_by: snapshot.updated_by,
            read_receipt: snapshot.read_receipt,
        };
        let value =
            serde_json::to_value(&body).map_err(|_| invalid_enterprise_governance_request())?;
        if store.redactor_union(&proof.redactor).value(&value) != value {
            return Err(store_failure(anyhow::anyhow!(
                "enterprise workspace policy requires redaction"
            )));
        }
        Ok(Json(body))
    })
    .await
}

async fn put_workspace_policy(
    State(state): State<GatewayState>,
    request: Request,
) -> ApiResult<Json<EnterpriseWorkspacePolicyWriteResponseV1>> {
    let (mut parts, body) = request.into_parts();
    if parts.uri.query().is_some() {
        return Err(invalid_enterprise_governance_request());
    }
    let proof = VerifiedHuman::from_request_parts_for_writer(&mut parts, &state).await?;
    let headers = parts.headers.clone();
    preflight_admin_write(&state, &proof, &headers).await?;

    let (_, req) = delegated_change_body::<PutWorkspacePolicyRequestV1>(
        Request::from_parts(parts, body),
        ENTERPRISE_GOV_BODY_MAX_BYTES,
        invalid_enterprise_governance_request,
    )
    .await?;

    let lifecycle = req.instance_lifecycle_mode.trim().to_owned();
    if !matches!(lifecycle.as_str(), "persistent" | "ephemeral")
        || !(MIN_POLICY_STORAGE_MIB..=MAX_POLICY_STORAGE_MIB).contains(&req.default_storage_mib)
        || !(MIN_POLICY_IDLE_SLEEP_SECS..=MAX_POLICY_IDLE_SLEEP_SECS)
            .contains(&req.default_idle_sleep_secs)
        || req.allowed_model_ids.is_empty()
        || req.allowed_model_ids.len() > 64
    {
        return Err(invalid_enterprise_governance_request());
    }
    let mut seen_models = BTreeSet::new();
    let mut allowed_model_ids = Vec::with_capacity(req.allowed_model_ids.len());
    for raw in &req.allowed_model_ids {
        let trimmed = raw.trim();
        if !valid_model_id_token(trimmed, true) || !seen_models.insert(trimmed.to_ascii_lowercase())
        {
            return Err(invalid_enterprise_governance_request());
        }
        allowed_model_ids.push(trimmed.to_owned());
    }
    let default_model_id = req.default_model_id.trim().to_owned();
    if !valid_model_id_token(&default_model_id, false) {
        return Err(invalid_enterprise_governance_request());
    }
    let policy = EnterpriseWorkspacePolicyV1 {
        instance_lifecycle_mode: lifecycle,
        default_storage_mib: req.default_storage_mib,
        default_idle_sleep_secs: req.default_idle_sleep_secs,
        allowed_model_ids,
        default_model_id: default_model_id.clone(),
        aifm_skills_auto_sync: req.aifm_skills_auto_sync,
    };
    if !policy.allows_model(&default_model_id) {
        return Err(invalid_enterprise_governance_request());
    }

    let selected = headers.clone();
    run_human_writer(&state, &proof, Some(&selected), move |state, proof| {
        let (context, tenant, scope) = selected_context_for_writer(&state, &proof, &headers)?;
        require_admin_write(&scope)?;
        let store = tenant.store.sqlite_api()?;
        let owned = state
            .owned_human
            .as_ref()
            .ok_or_else(human_sources::unavailable)?;
        let index = owned_context_source(&state, &proof, &tenant)?;
        let actor_display_name = owned
            .profile_snapshot_display_name(index, store, scope.principal(), &proof.redactor)
            .unwrap_or_else(|| "Administrator".to_owned());
        let stored = owned.enterprise_update_workspace_policy(
            index,
            store,
            &scope,
            policy,
            &actor_display_name,
            &proof.redactor,
            || session_still_authorized(&state, &proof, &context),
        )?;
        reauthenticate_for_writer(&state, &proof)?;
        context.ensure_valid().map_err(state_failure)?;
        let response = EnterpriseWorkspacePolicyWriteResponseV1 {
            version: 1,
            tenant_id: stored.tenant_id,
            policy: stored.policy,
            updated_at: stored.updated_at,
            updated_by: stored.updated_by,
            audit_event_id: stored.audit_event_id,
            audit_hash: stored.audit_hash,
        };
        let value =
            serde_json::to_value(&response).map_err(|_| invalid_enterprise_governance_request())?;
        if store.redactor_union(&proof.redactor).value(&value) != value {
            return Err(store_failure(anyhow::anyhow!(
                "enterprise workspace policy write response requires redaction"
            )));
        }
        Ok(Json(response))
    })
    .await
}

#[cfg(test)]
pub(crate) fn m338d_merge_discovered_models(
    payload: &Value,
    default_model_id: &str,
) -> (Vec<(String, String, bool)>, usize, bool) {
    let parsed = parse_discovered_models_payload(payload);
    let total = parsed.total_discovered;
    let truncated = parsed.truncated;
    let mut merged: BTreeMap<String, DiscoveredModelEntry> = BTreeMap::new();
    for entry in sovereign_active_models_catalog() {
        merged.insert(entry.id.to_ascii_lowercase(), entry);
    }
    for entry in parsed.entries {
        merged.insert(entry.id.to_ascii_lowercase(), entry);
    }
    let rows = merged
        .into_values()
        .map(|entry| {
            let is_default = entry.id.eq_ignore_ascii_case(default_model_id);
            (entry.id, entry.status, is_default)
        })
        .collect();
    (rows, total, truncated)
}

#[cfg(test)]
mod enterprise_governance_contract_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn aui_3571_3572_3573_parse_discovered_models_tracks_declared_fields_and_truncation() {
        let mut raw_models = Vec::new();
        raw_models.push(json!({
            "id": "declared-model",
            "display_name": "Declared Model",
            "provider": "Internal",
            "capabilities": ["text", "tools"],
            "context_window": 131072,
            "status": "active"
        }));
        raw_models.push(json!({
            "id": "defaulted-model",
            "display_name": "Defaulted Model"
        }));
        for idx in 0..135 {
            raw_models.push(json!({
                "id": format!("extra-model-{idx:03}"),
                "capabilities": ["text"],
                "context_window": 32768
            }));
        }
        let parsed = parse_discovered_models_payload(&json!({ "models": raw_models }));
        assert_eq!(parsed.entries.len(), MODELS_DISCOVERY_LIMIT);
        assert_eq!(parsed.total_discovered, 137);
        assert!(parsed.truncated);

        let declared = parsed
            .entries
            .iter()
            .find(|m| m.id == "declared-model")
            .expect("declared-model");
        assert_eq!(declared.model_source, "live_discovered");
        assert!(declared.capabilities_declared);
        assert!(declared.context_window_declared);
        assert_eq!(declared.context_window, 131_072);

        let defaulted = parsed
            .entries
            .iter()
            .find(|m| m.id == "defaulted-model")
            .expect("defaulted-model");
        assert_eq!(defaulted.model_source, "live_discovered");
        assert!(!defaulted.capabilities_declared);
        assert!(!defaulted.context_window_declared);
        assert_eq!(defaulted.context_window, 200_000);
        assert_eq!(defaulted.capabilities, vec!["text", "streaming", "tools"]);

        let small = parse_discovered_models_payload(&json!({
            "models": [{ "id": "single-live", "capabilities": ["text"], "context_window": 8192 }]
        }));
        assert_eq!(small.entries.len(), 1);
        assert_eq!(small.total_discovered, 1);
        assert!(!small.truncated);

        let builtin = sovereign_active_models_catalog();
        assert_eq!(builtin.len(), 1);
        assert_eq!(builtin[0].model_source, "builtin_sovereign");
        assert!(builtin[0].capabilities_declared);
        assert!(builtin[0].context_window_declared);
    }

    #[test]
    fn m342_validate_xai_preset_and_openai_compatible_profile() {
        assert_eq!(validate_provider_kind("xai").unwrap(), "xai");
        assert_eq!(
            validate_provider_kind("openai_compatible").unwrap(),
            "openai_compatible"
        );
        assert!(validate_provider_kind("grok").is_err());
        assert!(is_xai_profile("xai", XAI_DEFAULT_ENDPOINT));
        assert!(is_xai_profile("openai_compatible", "https://api.x.ai/v1"));
        assert!(!is_xai_profile(
            "openai_compatible",
            "https://api.openai.com/v1"
        ));
        assert!(!is_xai_profile("xai", "https://169.254.169.254/v1"));
        assert!(!is_xai_profile("xai", "https://evil.example/v1"));
        assert_eq!(default_endpoint_for_kind("xai", ""), XAI_DEFAULT_ENDPOINT);
        assert_eq!(
            xai_models_discovery_url(XAI_DEFAULT_ENDPOINT).as_deref(),
            Some("https://api.x.ai/v1/models")
        );
        assert!(xai_models_discovery_url("https://evil.example/v1").is_none());
        assert!(require_canonical_xai_endpoint("xai", XAI_DEFAULT_ENDPOINT).is_ok());
        assert!(require_canonical_xai_endpoint("xai", "https://evil.example/v1").is_err());
        assert_eq!(XAI_DEFAULT_MODEL, "grok-4.20-non-reasoning");
        assert_eq!(
            XAI_SUGGESTED_MODELS,
            [
                "grok-4.20-non-reasoning",
                "grok-4.3",
                "grok-4.5",
                "grok-4.6",
                "grok-4.7"
            ]
        );
        for forbidden in [
            "grok-4-fast-non-reasoning",
            "grok-4.1-fast-non-reasoning",
            "grok-2",
            "grok-3",
        ] {
            assert!(
                !XAI_SUGGESTED_MODELS.contains(&forbidden),
                "forbidden model {forbidden} must stay out of the xAI preset"
            );
        }
    }

    #[test]
    fn m342_parse_xai_openai_compatible_models_payload() {
        let parsed = parse_discovered_models_payload(&json!({
            "object": "list",
            "data": [
                {
                    "id": "grok-4.20-non-reasoning",
                    "object": "model",
                    "owned_by": "xai"
                },
                {
                    "id": "grok-4.7",
                    "object": "model",
                    "owned_by": "xai"
                }
            ]
        }));
        assert_eq!(parsed.entries.len(), 2);
        assert_eq!(parsed.entries[0].id, "grok-4.20-non-reasoning");
        assert_eq!(parsed.entries[0].provider, "xai");
        assert_eq!(parsed.entries[1].id, "grok-4.7");
        assert!(!parsed.truncated);
    }

    #[test]
    fn m342_airgap_lane_refuses_api_x_ai() {
        assert!(crate::local_pro::egress::is_forbidden_external_llm_host(
            "api.x.ai"
        ));
        assert!(crate::local_pro::egress::FORBIDDEN_EXTERNAL_LLM_HOSTS.contains(&"api.x.ai"));
        assert!(crate::local_pro::egress::FORBIDDEN_EXTERNAL_LLM_HOSTS.contains(&"x.ai"));
        assert!(airgap_refuses_xai_on_lane(
            true,
            "xai",
            XAI_DEFAULT_ENDPOINT
        ));
        assert!(airgap_refuses_xai_on_lane(
            true,
            "openai_compatible",
            "https://api.x.ai/v1"
        ));
        assert!(!airgap_refuses_xai_on_lane(
            false,
            "xai",
            XAI_DEFAULT_ENDPOINT
        ));
        assert!(!airgap_refuses_xai_on_lane(
            true,
            "local_openai",
            "https://local-llm.ovtp-local-llm.svc.cluster.local:8443"
        ));
        assert!(
            validate_xai_patch_policy_on_lane(
                true,
                false,
                "openai_compatible",
                "https://api.x.ai/v1"
            )
            .is_ok(),
            "Airgap must allow disabling a previously stored xAI provider"
        );
        assert!(
            validate_xai_patch_policy_on_lane(
                true,
                true,
                "openai_compatible",
                "https://api.x.ai/v1"
            )
            .is_err(),
            "Airgap must reject keeping or enabling an xAI provider"
        );
        assert!(
            validate_xai_patch_policy_on_lane(false, false, "xai", "https://evil.example/v1")
                .is_err(),
            "kind=xai must always require the canonical xAI endpoint even when disabled"
        );
        assert!(
            validate_xai_patch_policy_on_lane(false, true, "xai", XAI_DEFAULT_ENDPOINT).is_ok()
        );
    }
}
