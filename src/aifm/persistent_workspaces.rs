//! Mode 2 Persistent Unleash Workspaces with Zero-Trust Web UI (`aifm.persistent-workspace.v1`).
//!
//! Coordinates with:
//! - Mandat 42 (`Unleash`): `persistent_confined_ui` mode (`UNLEASH_WEB_BASE_PATH`,
//!   HMAC-signed `x-aiguard-*` proxy identity headers, mandatory GuardPort v1.1 + AIFM C14).
//! - Mandat 43 (`ovpt-aifm`): Mode 2 lifecycle, quotas, and `/ui-ticket` issuance.
//! - Mandat 44 (`ovpt-hector`): 1-click browser access via AIFM -> AI-Guard UI proxy.
//!
//! Non-negotiable invariants (fail-closed):
//! - Zero host port publication (`-p` / `hostPort` forbidden); all UI traffic traverses
//!   AI-Guard's authenticated `/ui-proxy/workspaces/{workspace_id}/*` reverse proxy.
//! - Zero LLM/OAuth secrets in container/Pod env or mounts (`verify_worker_zero_llm_secrets`).
//! - Hardened Docker (`--runtime=runsc|kata*`, `--pull=never`, `--read-only`, `--cap-drop=ALL`,
//!   `no-new-privileges`, `1000:1000`, verified `Internal == true` network, dedicated volume
//!   `aig-pw-*`).
//! - Hardened Kubernetes (PSS `restricted`, `ReadWriteOncePod` PVC, strict `NetworkPolicy`
//!   allowing ONLY `gateway -> unleash-web` and `pod -> GuardPort mTLS + AIFM C14 mTLS`).
//! - Single-use `ui-ticket` (stored as SHA-256 hash only) exchanged into a cookie bound
//!   cryptographically to `(tenant_id, owner_principal_id, workspace_id, generation)`.

use crate::egress::browser_profile::verify_worker_zero_llm_secrets;
use crate::runtime::kubernetes::{
    ExecPodError, KubernetesAuthorityV1, KubernetesCredentials, KubernetesError, KubernetesResult,
    MissionRequestPurpose, Transport,
    runtime_class::{
        is_qualified_kernel_isolation_handler, network_policy_has_public_ip_block,
        network_policy_has_wildcard_egress,
    },
};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

pub const PERSISTENT_WORKSPACE_SCHEMA_V1: &str = "aifm.persistent-workspace.v1";
pub const MIN_WORKSPACE_STORAGE_MIB: u32 = 256;
pub const MAX_WORKSPACE_STORAGE_MIB: u32 = 102_400;
pub const DEFAULT_WORKSPACE_STORAGE_MIB: u32 = 512;
pub const DEFAULT_WORKSPACE_DIR: &str = "/workspace/work";
pub const DEFAULT_SKILLS_DIR: &str = "/workspace/.unleash/skills";
pub const DEFAULT_AIFM_SKILLS_URL: &str =
    "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/skills/published";
pub const DEFAULT_MODELS_CATALOG_URL: &str =
    "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/worker-missions/models";
pub const PVC_ACCESS_MODE_RWOP: &str = "ReadWriteOncePod";
pub const PVC_ACCESS_MODE_RWO: &str = "ReadWriteOnce";
/// Strictly path-scoped workspace session cookie (`Path=/ui-proxy/workspaces/{workspace_id};
/// Secure; HttpOnly; SameSite=Strict`, PISTE-GUARD-04) so the browser never transmits the
/// workspace session cookie to `/auth/oidc/*`, `/api/v1/human/*`, or sibling workspaces.
pub const UI_PROXY_COOKIE_NAME: &str = "__Secure-aiguard_ws_ui";
pub const UI_PROXY_PATH_PREFIX: &str = "/ui-proxy/workspaces";
pub const DEFAULT_UNLEASH_WEB_PORT: u16 = 3000;
pub const MIN_UI_TICKET_TTL_SECS: u64 = 10;
pub const MAX_UI_TICKET_TTL_SECS: u64 = 120;
pub const DEFAULT_UI_TICKET_TTL_SECS: u64 = 60;
pub const DEFAULT_UI_SESSION_TTL_SECS: u64 = 8 * 3600;
pub const MAX_WORKSPACE_SNAPSHOT_BYTES: u64 = 64 * 1024 * 1024;
pub const PROXY_IDENTITY_HMAC_DOMAIN: &[u8] = b"aiguard.ui_proxy.identity.v1\0";
const PROXY_IDENTITY_HMAC_DOMAIN_V2: &[u8] = b"aiguard.ui_proxy.identity.v2\0";
/// Canonical v3 request-bound HMAC domain (`M315` `[6]` / `[56]`, aligned byte-for-byte with
/// `Unleash/crates/unleash-web/src/auth/aiguard_proxy.rs`).
pub const PROXY_REQUEST_HMAC_DOMAIN_V3: &[u8] = b"aiguard.ui_proxy.request.v3\0";
/// Lowercase hex SHA-256 digest of the empty HTTP body (`b""`), also used for WebSocket GET upgrades.
pub const EMPTY_BODY_SHA256_HEX: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
pub const HEADER_AIGUARD_AUTH_VERSION: &str = "x-aiguard-auth-version";
pub const HEADER_AIGUARD_NONCE: &str = "x-aiguard-nonce";
pub const HEADER_AIGUARD_BODY_SHA256: &str = "x-aiguard-body-sha256";
pub const AIGUARD_PROXY_AUTH_VERSION_V3: &str = "3";
pub const PROXY_TICKET_BINDING_HMAC_DOMAIN: &[u8] = b"aiguard.ui_proxy.ticket_binding.v1\0";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PersistentWorkspaceStateV1 {
    Provisioning,
    Running,
    Paused,
    Stopped,
    Killed,
    Error,
}

impl PersistentWorkspaceStateV1 {
    pub(super) const fn can_start(self) -> bool {
        !matches!(self, Self::Running | Self::Killed)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Provisioning => "PROVISIONING",
            Self::Running => "RUNNING",
            Self::Paused => "PAUSED",
            Self::Stopped => "STOPPED",
            Self::Killed => "KILLED",
            Self::Error => "ERROR",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "PROVISIONING" => Some(Self::Provisioning),
            "RUNNING" => Some(Self::Running),
            "PAUSED" => Some(Self::Paused),
            "STOPPED" => Some(Self::Stopped),
            "KILLED" => Some(Self::Killed),
            "ERROR" => Some(Self::Error),
            _ => None,
        }
    }
}

#[test]
fn repeated_workspace_start_preserves_the_active_generation() {
    use PersistentWorkspaceStateV1::*;
    assert!(Provisioning.can_start());
    assert!(Paused.can_start());
    assert!(Stopped.can_start());
    assert!(Error.can_start());
    assert!(!Killed.can_start());
    assert!(!Running.can_start());
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistentWorkspaceRuntimeKindV1 {
    #[default]
    Docker,
    Kubernetes,
}

impl PersistentWorkspaceRuntimeKindV1 {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Kubernetes => "kubernetes",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "docker" => Some(Self::Docker),
            "kubernetes" => Some(Self::Kubernetes),
            _ => None,
        }
    }
}

const fn default_cpu_millicores() -> u32 {
    1_000
}
const fn default_memory_mib() -> u32 {
    1_024
}
const fn default_storage_gib() -> u32 {
    10
}
const fn default_pids_limit() -> u32 {
    256
}
const fn default_idle_sleep_secs() -> u64 {
    1_800
}
const fn default_ttl_secs() -> u64 {
    7 * 24 * 3600
}
const fn default_internal_ui_port() -> u16 {
    DEFAULT_UNLEASH_WEB_PORT
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersistentWorkspaceResourcesV1 {
    #[serde(default = "default_cpu_millicores")]
    pub cpu_millicores: u32,
    #[serde(default = "default_memory_mib")]
    pub memory_mib: u32,
    #[serde(default = "default_storage_gib")]
    pub storage_gib: u32,
    /// Optional fine-grained PVC storage size in MiB (`256..=102400`, e.g. `256`–`512` MiB for M306).
    /// When present, overrides `storage_gib` in PVC manifests and aggregate quota accounting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_mib: Option<u32>,
    #[serde(default = "default_pids_limit")]
    pub pids_limit: u32,
}

impl Default for PersistentWorkspaceResourcesV1 {
    fn default() -> Self {
        Self {
            cpu_millicores: default_cpu_millicores(),
            memory_mib: default_memory_mib(),
            storage_gib: default_storage_gib(),
            storage_mib: None,
            pids_limit: default_pids_limit(),
        }
    }
}

impl PersistentWorkspaceResourcesV1 {
    pub fn validate(&self) -> Result<(), String> {
        if !(100..=16_000).contains(&self.cpu_millicores) {
            return Err("cpu_millicores must be between 100 and 16000".into());
        }
        if !(128..=16_384).contains(&self.memory_mib) {
            return Err("memory_mib must be between 128 and 16384".into());
        }
        if !(1..=100).contains(&self.storage_gib) {
            return Err("storage_gib must be between 1 and 100".into());
        }
        if let Some(mib) = self.storage_mib
            && !(MIN_WORKSPACE_STORAGE_MIB..=MAX_WORKSPACE_STORAGE_MIB).contains(&mib)
        {
            return Err(format!(
                "storage_mib must be between {MIN_WORKSPACE_STORAGE_MIB} and {MAX_WORKSPACE_STORAGE_MIB}"
            ));
        }
        if !(32..=1_024).contains(&self.pids_limit) {
            return Err("pids_limit must be between 32 and 1024".into());
        }
        Ok(())
    }

    /// Effective PVC storage allocation in MiB (used for aggregate quota enforcement).
    pub const fn storage_mib_effective(&self) -> u64 {
        match self.storage_mib {
            Some(mib) => mib as u64,
            None => (self.storage_gib as u64).saturating_mul(1024),
        }
    }

    /// Canonical Kubernetes resource quantity emitted in `PVC.spec.resources.requests.storage`.
    pub fn storage_quantity(&self) -> String {
        match self.storage_mib {
            Some(mib) => format!("{mib}Mi"),
            None => format!("{}Gi", self.storage_gib),
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersistentWorkspaceC14RelayConfigV1 {
    pub relay_url: String,
    pub model_profile_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtls_secret_name: Option<String>,
    pub guardport_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_url: Option<String>,
    #[serde(default = "default_internal_ui_port")]
    pub internal_ui_port: u16,
    /// Optional per-workspace C14 relay token (`CLDB-194`).
    /// Accepted on deserialize, stored privately in SQLite for `start`, NEVER serialized
    /// in public JSON responses, NEVER logged (`Debug` redacts it), and NEVER exposed in env.
    #[serde(default, skip_serializing)]
    pub relay_token: Option<String>,
}

impl std::fmt::Debug for PersistentWorkspaceC14RelayConfigV1 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistentWorkspaceC14RelayConfigV1")
            .field("relay_url", &self.relay_url)
            .field("model_profile_id", &self.model_profile_id)
            .field("mtls_secret_name", &self.mtls_secret_name)
            .field("guardport_url", &self.guardport_url)
            .field("return_url", &self.return_url)
            .field("internal_ui_port", &self.internal_ui_port)
            .field(
                "relay_token",
                &self.relay_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl PersistentWorkspaceC14RelayConfigV1 {
    pub fn validate(&self) -> Result<(), String> {
        validate_https_url(&self.relay_url, "relay_url")?;
        validate_https_url(&self.guardport_url, "guardport_url")?;
        if let Some(ret) = &self.return_url {
            validate_https_url(ret, "return_url")?;
        }
        if self.model_profile_id.trim().is_empty()
            || self.model_profile_id.len() > 128
            || !self
                .model_profile_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
        {
            return Err("invalid model_profile_id".into());
        }
        if let Some(sec) = &self.mtls_secret_name
            && (sec.is_empty()
                || sec.len() > 253
                || !sec.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.'
                }))
        {
            return Err("invalid mtls_secret_name".into());
        }
        if self.internal_ui_port < 1024 {
            return Err("internal_ui_port must be an unprivileged port (>= 1024)".into());
        }
        if let Some(tok) = &self.relay_token
            && (tok.is_empty()
                || tok.len() > 4096
                || tok.chars().any(|c| c.is_control() || c.is_whitespace()))
        {
            return Err("invalid relay_token".into());
        }
        Ok(())
    }

    /// Private SQLite persistence format retaining `relay_token` for `create -> start`
    /// while `Serialize` keeps `relay_token` strictly omitted from all public responses.
    pub(crate) fn to_storage_json(&self) -> Result<String, serde_json::Error> {
        #[derive(Serialize)]
        struct StorageView<'a> {
            relay_url: &'a str,
            model_profile_id: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            mtls_secret_name: Option<&'a str>,
            guardport_url: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            return_url: Option<&'a str>,
            internal_ui_port: u16,
            #[serde(skip_serializing_if = "Option::is_none")]
            relay_token: Option<&'a str>,
        }
        serde_json::to_string(&StorageView {
            relay_url: &self.relay_url,
            model_profile_id: &self.model_profile_id,
            mtls_secret_name: self.mtls_secret_name.as_deref(),
            guardport_url: &self.guardport_url,
            return_url: self.return_url.as_deref(),
            internal_ui_port: self.internal_ui_port,
            relay_token: self.relay_token.as_deref(),
        })
    }
}

fn validate_https_url(raw: &str, field: &str) -> Result<(), String> {
    if raw.len() > 512 || !raw.starts_with("https://") {
        return Err(format!("{field} must be a bounded https:// URL"));
    }
    if raw
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '@' | '?' | '#'))
    {
        return Err(format!(
            "{field} contains forbidden characters (credentials/query/fragment)"
        ));
    }
    Ok(())
}

/// Closed request body for `POST /api/v1/installations/{id}/persistent-workspaces`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreatePersistentWorkspaceRequestV1 {
    pub schema_version: String,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    /// Optional explicit tenant_id — if provided, MUST equal the authenticated installation's tenant_id.
    #[serde(default)]
    pub tenant_id: Option<Uuid>,
    pub owner_principal_id: String,
    #[serde(default)]
    pub owner_display_name: Option<String>,
    pub label: String,
    pub image_digest: String,
    #[serde(default)]
    pub resources: PersistentWorkspaceResourcesV1,
    #[serde(default = "default_idle_sleep_secs")]
    pub idle_sleep_secs: u64,
    #[serde(default = "default_ttl_secs")]
    pub ttl_secs: u64,
    #[serde(default)]
    pub runtime_kind: PersistentWorkspaceRuntimeKindV1,
    pub c14_relay_config: PersistentWorkspaceC14RelayConfigV1,
    /// Optional business data-workspace UUID (`ovpt.workspaces.v1`), immutable once bound.
    #[serde(default)]
    pub data_workspace_id: Option<Uuid>,
    /// Optional non-PII readable business data-workspace slug (e.g. `ws-rh`).
    #[serde(default)]
    pub data_workspace_slug: Option<String>,
}

impl CreatePersistentWorkspaceRequestV1 {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != PERSISTENT_WORKSPACE_SCHEMA_V1 {
            return Err("unsupported schema_version".into());
        }
        if self.workspace_id.is_some_and(|id| id.is_nil()) {
            return Err("workspace_id cannot be nil".into());
        }
        validate_principal_id(&self.owner_principal_id)?;
        if let Some(name) = &self.owner_display_name {
            validate_display_text(name, "owner_display_name", 128)?;
        }
        validate_display_text(&self.label, "label", 128)?;
        if !(60..=86_400).contains(&self.idle_sleep_secs) {
            return Err("idle_sleep_secs must be between 60 and 86400".into());
        }
        if !(300..=30 * 24 * 3600).contains(&self.ttl_secs) {
            return Err("ttl_secs must be between 300 and 2592000".into());
        }
        self.resources.validate()?;
        self.c14_relay_config.validate()?;
        crate::aifm::model::validate_optional_data_workspace(
            self.data_workspace_id,
            self.data_workspace_slug.as_deref(),
            false,
        )
        .map_err(str::to_owned)?;
        Ok(())
    }
}

pub fn validate_principal_id(raw: &str) -> Result<(), String> {
    if raw.is_empty() || raw.len() > 256 || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("invalid owner_principal_id".into());
    }
    Ok(())
}

pub(crate) fn validate_display_text(raw: &str, field: &str, max_len: usize) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > max_len
        || trimmed.chars().count() > max_len
        || trimmed
            .chars()
            .any(|c| c.is_control() || crate::guard_v1::wire::is_forbidden_bidi_char(c))
    {
        return Err(format!("invalid {field}"));
    }
    Ok(())
}

/// Closed optional request body for `POST /api/v1/human/persistent-workspaces`.
/// Strictly rejects any tenant, principal, role, capability, image, resource, or relay override.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnsurePersonalWorkspaceRequestV1 {
    #[serde(default)]
    pub label: Option<String>,
}

impl EnsurePersonalWorkspaceRequestV1 {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(label) = &self.label {
            validate_display_text(label, "label", 128)?;
        }
        Ok(())
    }
}

/// Canonical persistent Unleash workspace view (`aifm.persistent-workspace.v1`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceRecordV1 {
    pub schema_version: String,
    pub workspace_id: Uuid,
    pub installation_id: Uuid,
    pub tenant_id: Uuid,
    pub owner_principal_id: String,
    pub owner_display_name: String,
    pub label: String,
    pub state: PersistentWorkspaceStateV1,
    pub generation: u64,
    pub runtime_kind: PersistentWorkspaceRuntimeKindV1,
    pub image_digest: String,
    pub image_ref: String,
    pub volume_name: String,
    pub workload_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub internal_ui_endpoint: Option<String>,
    pub ui_base_path: String,
    pub resources: PersistentWorkspaceResourcesV1,
    pub idle_sleep_secs: u64,
    pub ttl_secs: u64,
    pub c14_relay_config: PersistentWorkspaceC14RelayConfigV1,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_checkpoint_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_checkpoint_bytes: Option<u64>,
    pub storage_bytes_used: u64,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_active_at: i64,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub killed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kill_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_workspace_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_workspace_slug: Option<String>,
}

impl PersistentWorkspaceRecordV1 {
    /// Admission and completion both require a live workspace, including on resume.
    pub const fn can_start_at(&self, now_unix: i64) -> bool {
        // A durable kill request precedes runtime confirmation and the KILLED transition.
        self.state.can_start() && self.kill_reason.is_none() && now_unix < self.expires_at
    }

    /// Clear private write-only secret material (such as `c14_relay_config.relay_token`)
    /// before exposing the record on any public API/read path (`CLDB-194`).
    pub fn redact_secrets(&mut self) {
        self.c14_relay_config.relay_token = None;
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceListResponseV1 {
    pub schema_version: String,
    pub items: Vec<PersistentWorkspaceRecordV1>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersistentWorkspaceActionRequestV1 {
    #[serde(default)]
    pub schema_version: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub data_workspace_id: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceCheckpointResponseV1 {
    pub schema_version: String,
    pub workspace_id: Uuid,
    pub checkpoint_id: Uuid,
    pub sha256: String,
    pub size_bytes: u64,
    pub created_at: i64,
    pub audit_seq: i64,
    pub audit_hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IssueUiTicketRequestV1 {
    pub schema_version: String,
    pub owner_principal_id: String,
    #[serde(default)]
    pub owner_display_name: Option<String>,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub data_workspace_id: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiTicketResponseV1 {
    pub schema_version: String,
    pub workspace_id: Uuid,
    pub ticket: String,
    pub exchange_path: String,
    /// UX-23: same-origin interstitial launch path (`/ui-proxy/workspaces/{workspace_id}/_auth/launch`)
    /// so browsers never issue a cross-origin POST or GET against `_auth/exchange`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub launch_path: String,
    pub ui_base_path: String,
    pub expires_at: i64,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_workspace_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_workspace_slug: Option<String>,
    /// OPUS-033: absolute browser origin serving this workspace UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_origin: Option<String>,
}

/// Non-sensitive readiness status for a persistent Unleash workspace (`UX-23`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceReadinessV1 {
    pub state: PersistentWorkspaceStateV1,
    pub ready: bool,
    pub stage: String,
    /// AUI-3832: true when `expires_at <= now` so callers distinguish expiry from sleep.
    #[serde(default)]
    pub expired: bool,
    /// AUI-3564: true when a provisioning/start transition is actively running.
    #[serde(default)]
    pub transition_active: bool,
}

/// Audited result of an operator/owner-triggered AIFM skills sync request (`UX-27`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceSkillsSyncResponseV1 {
    pub schema_version: String,
    pub workspace_id: Uuid,
    pub status: String,
    pub aifm_skills_url: String,
    pub synced_at: String,
    pub audit_seq: i64,
    pub audit_hash: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KillPersistentWorkspaceRequestV1 {
    #[serde(default)]
    pub schema_version: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub remove_volume: bool,
    #[serde(default)]
    pub data_workspace_id: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentWorkspaceDeleteResponseV1 {
    pub schema_version: String,
    pub workspace_id: Uuid,
    pub state: PersistentWorkspaceStateV1,
    pub volume_removed: bool,
    /// CLD-087: Honest volume erasure outcome (`deleted`, `retained_or_purge_pending`, or
    /// `not_requested`). Never attests `deleted` while cluster storage retains or archives data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume_erasure_status: Option<String>,
    pub ui_sessions_revoked: u64,
}

/// Verified UI proxy session context returned on every HTTP/SSE/WebSocket request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedUiProxySessionV1 {
    pub session_id: Uuid,
    pub workspace_id: Uuid,
    pub installation_id: Uuid,
    pub tenant_id: Uuid,
    pub owner_principal_id: String,
    pub owner_display_name: String,
    pub generation: u64,
    pub internal_ui_endpoint: String,
    pub proxy_hmac_key: Vec<u8>,
    pub expires_at: i64,
    pub data_workspace_id: Option<Uuid>,
    pub data_workspace_slug: Option<String>,
}

/// Outcome of validating a UI proxy session against a requested `workspace_id`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UiProxyAccessError {
    /// Missing, malformed, expired, or unknown cookie/ticket (`401 Unauthorized`).
    Unauthorized(&'static str),
    /// Valid session or ticket attempting cross-tenant, cross-owner, wrong-workspace,
    /// paused/stopped/killed workspace, or live Kill-Switch revoked access (`403 Forbidden`).
    Forbidden(&'static str),
    /// Backing store unavailable (`503 Service Unavailable`).
    Unavailable(&'static str),
}

/// Compute lowercase hex SHA-256 of arbitrary bytes.
pub fn sha256_hex_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Generate a 32-byte (64-hex) cryptographically secure opaque token via `ring::rand::SystemRandom`.
pub fn generate_opaque_secret_token() -> Result<String, &'static str> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 32];
    rng.fill(&mut buf).map_err(|_| "csprng_failed")?;
    Ok(hex::encode(buf))
}

/// Derive a dedicated per-workspace 32-byte HMAC-SHA256 signing key (Zero-Secret: never an LLM key).
pub fn generate_proxy_hmac_key() -> Result<Vec<u8>, &'static str> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 32];
    rng.fill(&mut buf).map_err(|_| "csprng_failed")?;
    Ok(buf.to_vec())
}

/// Prefix identifying per-workspace GuardPort v1.1 Bearer tokens (`CLDB-114`).
pub const WORKSPACE_GUARD_TOKEN_PREFIX: &str = "aigw1.";

const WORKSPACE_GUARD_TOKEN_DOMAIN_V2: &[u8] = b"aiguard.guardport.workspace_token.v2\0";
const WORKSPACE_GUARD_HMAC_DOMAIN_V2: &[u8] = b"aiguard.guardport.workspace_hmac.v2\0";

/// Deterministically derive `(workspace-guard.token, workspace-guard-hmac.key)` from the
/// workspace's rotated `proxy_hmac_key` AND explicit `generation` (`M315` `[6]` + `CLDB-114`).
///
/// Mixing `generation` together with key rotation on every pause/resume ensures that
/// credentials compromised during generation `N` are immediately invalidated at generation `N+1`.
/// The returned signing key is lowercase ASCII hex text whose raw UTF-8 bytes ARE the HMAC key
/// (matching `workspace-guard-hmac.key` without hex decoding).
pub fn derive_workspace_guard_credentials_for_generation(
    proxy_hmac_key: &[u8],
    tenant_id: Uuid,
    workspace_id: Uuid,
    generation: u64,
) -> Result<(String, String), &'static str> {
    if proxy_hmac_key.is_empty() {
        return Err("empty_hmac_key");
    }
    if generation == 0 {
        return Err("invalid_generation");
    }
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, proxy_hmac_key);
    let tenant_s = tenant_id.to_string();
    let ws_s = workspace_id.to_string();
    let gen_s = generation.to_string();

    let mut tok_msg = Vec::with_capacity(
        WORKSPACE_GUARD_TOKEN_DOMAIN_V2.len() + tenant_s.len() + ws_s.len() + gen_s.len() + 2,
    );
    tok_msg.extend_from_slice(WORKSPACE_GUARD_TOKEN_DOMAIN_V2);
    tok_msg.extend_from_slice(tenant_s.as_bytes());
    tok_msg.push(b'\n');
    tok_msg.extend_from_slice(ws_s.as_bytes());
    tok_msg.push(b'\n');
    tok_msg.extend_from_slice(gen_s.as_bytes());
    let tok_mac = hex::encode(ring::hmac::sign(&key, &tok_msg).as_ref());
    let token = format!("{WORKSPACE_GUARD_TOKEN_PREFIX}{tenant_s}.{ws_s}.{tok_mac}");

    let mut hmac_msg = Vec::with_capacity(
        WORKSPACE_GUARD_HMAC_DOMAIN_V2.len() + tenant_s.len() + ws_s.len() + gen_s.len() + 2,
    );
    hmac_msg.extend_from_slice(WORKSPACE_GUARD_HMAC_DOMAIN_V2);
    hmac_msg.extend_from_slice(tenant_s.as_bytes());
    hmac_msg.push(b'\n');
    hmac_msg.extend_from_slice(ws_s.as_bytes());
    hmac_msg.push(b'\n');
    hmac_msg.extend_from_slice(gen_s.as_bytes());
    let signing_key = hex::encode(ring::hmac::sign(&key, &hmac_msg).as_ref());

    Ok((token, signing_key))
}

/// Generation-1 convenience wrapper for [`derive_workspace_guard_credentials_for_generation`].
pub fn derive_workspace_guard_credentials(
    proxy_hmac_key: &[u8],
    tenant_id: Uuid,
    workspace_id: Uuid,
) -> Result<(String, String), &'static str> {
    derive_workspace_guard_credentials_for_generation(proxy_hmac_key, tenant_id, workspace_id, 1)
}

/// Parse a `aigw1.<tenant_uuid>.<workspace_uuid>.<mac_hex>` per-workspace GuardPort token.
pub fn parse_workspace_guard_token(token: &str) -> Option<(Uuid, Uuid, &str)> {
    let rest = token.strip_prefix(WORKSPACE_GUARD_TOKEN_PREFIX)?;
    let mut parts = rest.split('.');
    let tenant_raw = parts.next()?;
    let ws_raw = parts.next()?;
    let mac_hex = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let tenant_id = Uuid::parse_str(tenant_raw)
        .ok()
        .filter(|id| !id.is_nil() && id.to_string() == tenant_raw)?;
    let workspace_id = Uuid::parse_str(ws_raw)
        .ok()
        .filter(|id| !id.is_nil() && id.to_string() == ws_raw)?;
    if mac_hex.len() != 64
        || !mac_hex
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    Some((tenant_id, workspace_id, mac_hex))
}

/// Compute the deterministic HMAC-SHA256 signature attached by AI-Guard's UI proxy to
/// every forwarded HTTP/SSE/WebSocket request toward `unleash-web` (Mandat 42).
///
/// Canonical message (unscoped / legacy-compatible when `data_workspace_id` is `None`):
/// `aiguard.ui_proxy.identity.v1\0` || `tenant_id` || `\n` || `owner_principal_id` || `\n`
/// || `owner_display_name` || `\n` || `workspace_id` || `\n` || `generation` || `\n` || `ts_unix`
pub fn sign_proxy_identity_headers(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    generation: u64,
    ts_unix: i64,
) -> Result<String, &'static str> {
    sign_proxy_identity_headers_scoped(
        hmac_key,
        tenant_id,
        owner_principal_id,
        owner_display_name,
        workspace_id,
        None,
        generation,
        ts_unix,
    )
}

/// Scoped variant binding optional `data_workspace_id` (`X-AIGuard-Data-Workspace-Id`)
/// into `x-aiguard-auth-sig` using the canonical v2 domain for linked workspaces.
/// Without a data workspace, uses the v1 representation.
#[allow(clippy::too_many_arguments)]
pub fn sign_proxy_identity_headers_scoped(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    data_workspace_id: Option<Uuid>,
    generation: u64,
    ts_unix: i64,
) -> Result<String, &'static str> {
    type HmacSha256 = Hmac<Sha256>;
    let mut mac = HmacSha256::new_from_slice(hmac_key).map_err(|_| "invalid_hmac_key")?;
    let domain = if data_workspace_id.is_some() {
        PROXY_IDENTITY_HMAC_DOMAIN_V2
    } else {
        PROXY_IDENTITY_HMAC_DOMAIN
    };
    mac.update(domain);
    mac.update(tenant_id.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(owner_principal_id.as_bytes());
    mac.update(b"\n");
    mac.update(owner_display_name.as_bytes());
    mac.update(b"\n");
    mac.update(workspace_id.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(generation.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(ts_unix.to_string().as_bytes());
    if let Some(dws) = data_workspace_id {
        mac.update(b"\n");
        mac.update(dws.to_string().as_bytes());
    }
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verify an `x-aiguard-auth-sig` header in constant time (matches Mandat 42 Unleash verification).
#[allow(clippy::too_many_arguments)]
pub fn verify_proxy_identity_signature(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    generation: u64,
    ts_unix: i64,
    presented_sig_hex: &str,
) -> bool {
    verify_proxy_identity_signature_scoped(
        hmac_key,
        tenant_id,
        owner_principal_id,
        owner_display_name,
        workspace_id,
        None,
        generation,
        ts_unix,
        presented_sig_hex,
    )
}

/// Verify an `x-aiguard-auth-sig` header bound to optional `data_workspace_id` in constant time.
#[allow(clippy::too_many_arguments)]
pub fn verify_proxy_identity_signature_scoped(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    data_workspace_id: Option<Uuid>,
    generation: u64,
    ts_unix: i64,
    presented_sig_hex: &str,
) -> bool {
    let Ok(expected) = sign_proxy_identity_headers_scoped(
        hmac_key,
        tenant_id,
        owner_principal_id,
        owner_display_name,
        workspace_id,
        data_workspace_id,
        generation,
        ts_unix,
    ) else {
        return false;
    };
    let expected_bytes = expected.as_bytes();
    let presented_bytes = presented_sig_hex.as_bytes();
    expected_bytes.len() == presented_bytes.len()
        && crate::audit::constant_time_eq(expected_bytes, presented_bytes)
}

/// Generate a fresh 128-bit single-use lowercase hex nonce (`32` hex chars) for `x-aiguard-nonce`.
pub fn generate_proxy_request_nonce() -> Result<String, &'static str> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 16];
    rng.fill(&mut buf).map_err(|_| "csprng_failed")?;
    Ok(hex::encode(buf))
}

/// Compute lowercase 64-char hex SHA-256 of raw HTTP request body bytes.
pub fn sha256_hex_lowercase(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return EMPTY_BODY_SHA256_HEX.to_owned();
    }
    hex::encode(Sha256::digest(bytes))
}

fn is_valid_lowercase_hex(raw: &str, min_len: usize, max_len: usize) -> bool {
    raw.len() >= min_len
        && raw.len() <= max_len
        && raw.len().is_multiple_of(2)
        && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Compute the canonical v3 request-bound HMAC-SHA256 signature (`aiguard.ui_proxy.request.v3\0`)
/// attached by AI-Guard's UI proxy to every forwarded HTTP/SSE/WebSocket request toward
/// `unleash-web` (`M315` `[6]` / `[56]`).
///
/// Exact canonical byte layout (11 fields separated by `"\n"`, no trailing `"\n"`):
/// `b"aiguard.ui_proxy.request.v3\0"`
/// `|| tenant_id || "\n"`
/// `|| owner_principal_id || "\n"`
/// `|| owner_display_name || "\n"`
/// `|| workspace_id || "\n"`
/// `|| data_workspace_id_or_empty || "\n"`
/// `|| generation || "\n"`
/// `|| ts_unix || "\n"`
/// `|| nonce || "\n"`
/// `|| method_upper || "\n"`
/// `|| target || "\n"`
/// `|| body_sha256_hex`
#[allow(clippy::too_many_arguments)]
pub fn sign_proxy_request_headers_v3(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    data_workspace_id: Option<Uuid>,
    generation: u64,
    ts_unix: i64,
    nonce: &str,
    method: &str,
    target: &str,
    body_sha256_hex: &str,
) -> Result<String, &'static str> {
    if hmac_key.len() < 32 {
        return Err("invalid_hmac_key");
    }
    if generation == 0 {
        return Err("invalid_generation");
    }
    if owner_principal_id.is_empty()
        || owner_principal_id.chars().any(char::is_control)
        || owner_display_name.chars().any(char::is_control)
    {
        return Err("invalid_identity_header");
    }
    if !is_valid_lowercase_hex(nonce, 32, 64) {
        return Err("invalid_nonce");
    }
    let method_upper = method.to_ascii_uppercase();
    if method_upper.is_empty()
        || !method_upper
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b == b'-' || b.is_ascii_digit())
    {
        return Err("invalid_method");
    }
    if !target.starts_with('/') || target.chars().any(char::is_control) {
        return Err("invalid_target");
    }
    if !is_valid_lowercase_hex(body_sha256_hex, 64, 64) {
        return Err("invalid_body_sha256");
    }

    type HmacSha256 = Hmac<Sha256>;
    let mut mac = HmacSha256::new_from_slice(hmac_key).map_err(|_| "invalid_hmac_key")?;
    mac.update(PROXY_REQUEST_HMAC_DOMAIN_V3);
    mac.update(tenant_id.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(owner_principal_id.as_bytes());
    mac.update(b"\n");
    mac.update(owner_display_name.as_bytes());
    mac.update(b"\n");
    mac.update(workspace_id.to_string().as_bytes());
    mac.update(b"\n");
    if let Some(dws) = data_workspace_id {
        mac.update(dws.to_string().as_bytes());
    }
    mac.update(b"\n");
    mac.update(generation.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(ts_unix.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(nonce.as_bytes());
    mac.update(b"\n");
    mac.update(method_upper.as_bytes());
    mac.update(b"\n");
    mac.update(target.as_bytes());
    mac.update(b"\n");
    mac.update(body_sha256_hex.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verify a v3 request-bound `x-aiguard-auth-sig` header in constant time.
#[allow(clippy::too_many_arguments)]
pub fn verify_proxy_request_signature_v3(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    data_workspace_id: Option<Uuid>,
    generation: u64,
    ts_unix: i64,
    nonce: &str,
    method: &str,
    target: &str,
    body_sha256_hex: &str,
    presented_sig_hex: &str,
) -> bool {
    if !is_valid_lowercase_hex(presented_sig_hex, 64, 64) {
        return false;
    }
    let Ok(expected) = sign_proxy_request_headers_v3(
        hmac_key,
        tenant_id,
        owner_principal_id,
        owner_display_name,
        workspace_id,
        data_workspace_id,
        generation,
        ts_unix,
        nonce,
        method,
        target,
        body_sha256_hex,
    ) else {
        return false;
    };
    let expected_bytes = expected.as_bytes();
    let presented_bytes = presented_sig_hex.as_bytes();
    expected_bytes.len() == presented_bytes.len()
        && crate::audit::constant_time_eq(expected_bytes, presented_bytes)
}

/// Cryptographically bind a single-use UI ticket hash to the exact tuple
/// `(tenant_id, data_workspace_id, actor_id, persistent_workspace_id, generation)`.
pub fn sign_ui_ticket_binding(
    hmac_key: &[u8],
    ticket_sha256: &str,
    tenant_id: Uuid,
    data_workspace_id: Option<Uuid>,
    actor_id: &str,
    workspace_id: Uuid,
    generation: u64,
) -> Result<String, &'static str> {
    type HmacSha256 = Hmac<Sha256>;
    let mut mac = HmacSha256::new_from_slice(hmac_key).map_err(|_| "invalid_hmac_key")?;
    mac.update(PROXY_TICKET_BINDING_HMAC_DOMAIN);
    mac.update(ticket_sha256.as_bytes());
    mac.update(b"\n");
    mac.update(tenant_id.to_string().as_bytes());
    mac.update(b"\n");
    if let Some(dws) = data_workspace_id {
        mac.update(dws.to_string().as_bytes());
    } else {
        mac.update(b"-");
    }
    mac.update(b"\n");
    mac.update(actor_id.as_bytes());
    mac.update(b"\n");
    mac.update(workspace_id.to_string().as_bytes());
    mac.update(b"\n");
    mac.update(generation.to_string().as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verify a stored UI ticket cryptographic binding MAC in constant time.
#[allow(clippy::too_many_arguments)]
pub fn verify_ui_ticket_binding(
    hmac_key: &[u8],
    ticket_sha256: &str,
    tenant_id: Uuid,
    data_workspace_id: Option<Uuid>,
    actor_id: &str,
    workspace_id: Uuid,
    generation: u64,
    stored_mac_hex: &str,
) -> bool {
    let Ok(expected) = sign_ui_ticket_binding(
        hmac_key,
        ticket_sha256,
        tenant_id,
        data_workspace_id,
        actor_id,
        workspace_id,
        generation,
    ) else {
        return false;
    };
    let expected_bytes = expected.as_bytes();
    let stored_bytes = stored_mac_hex.as_bytes();
    expected_bytes.len() == stored_bytes.len()
        && crate::audit::constant_time_eq(expected_bytes, stored_bytes)
}

/// Deterministic hardened volume name (`aig-pw-<tenant8>-<workspace32>`).
pub fn workspace_volume_name(tenant_id: Uuid, workspace_id: Uuid) -> String {
    let t = tenant_id.simple().to_string();
    let w = workspace_id.simple().to_string();
    format!("aig-pw-{}-{}", &t[..8], w)
}

/// Allocate the checkpoint receipt ID and its archive name before capture.
pub fn workspace_checkpoint_target(workspace_id: Uuid, now: i64) -> (Uuid, String) {
    let checkpoint_id = Uuid::new_v4();
    (
        checkpoint_id,
        workspace_checkpoint_archive(workspace_id, now, checkpoint_id),
    )
}

pub fn workspace_checkpoint_archive(workspace_id: Uuid, at: i64, checkpoint_id: Uuid) -> String {
    format!("ws-{workspace_id}-{at}-{checkpoint_id}.tar.gz")
}

/// Deterministic hardened container/Pod name (`aig-pw-ws-<workspace12>`).
pub fn workspace_workload_name(workspace_id: Uuid) -> String {
    let w = workspace_id.simple().to_string();
    format!("aig-pw-ws-{}", &w[..12])
}

/// OPUS-033: `https://{workspace}.<suffix>` gives every workspace its own browser origin.
pub(crate) const UI_PROXY_WORKSPACE_ORIGIN_TEMPLATE: &str = "https://{workspace}.";

/// Derive the concrete browser origin serving `workspace_id` from a configured
/// fixed `ui_proxy_origin` or a `https://{workspace}.<suffix>` template (OPUS-033).
pub(crate) fn derive_ui_proxy_origin(configured: &str, workspace_id: Uuid) -> String {
    match configured.strip_prefix(UI_PROXY_WORKSPACE_ORIGIN_TEMPLATE) {
        Some(suffix) => format!("https://w-{}.{suffix}", workspace_id.simple()),
        None => configured.to_owned(),
    }
}

/// Derive the AIFM internal skills & models catalog endpoints from the workspace's C14 relay URL.
pub fn derive_aifm_internal_urls(relay_url: &str) -> (String, String) {
    if let Ok(parsed) = reqwest::Url::parse(relay_url)
        && parsed.scheme() == "https"
        && parsed.host_str().is_some()
    {
        let origin = parsed.origin().ascii_serialization();
        return (
            format!("{origin}/internal/v1/skills/published"),
            format!("{origin}/internal/v1/worker-missions/models"),
        );
    }
    (
        DEFAULT_AIFM_SKILLS_URL.to_owned(),
        DEFAULT_MODELS_CATALOG_URL.to_owned(),
    )
}

fn normalize_ui_proxy_origin(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix(UI_PROXY_WORKSPACE_ORIGIN_TEMPLATE)
        .map(|suffix| format!("https://{suffix}"))
        .unwrap_or_else(|| trimmed.to_owned())
}

fn is_home_arpa_url(raw: &str) -> bool {
    let normalized = normalize_ui_proxy_origin(raw);
    reqwest::Url::parse(&normalized)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| host == "home.arpa" || host.ends_with(".home.arpa"))
}

fn url_edition_lane(raw: &str) -> Option<&'static str> {
    let normalized = normalize_ui_proxy_origin(raw);
    let host = reqwest::Url::parse(&normalized)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))?;
    if host == "home.arpa" || host.ends_with(".home.arpa") {
        Some("home_arpa")
    } else if host.contains(".airgap.")
        || host.starts_with("airgap.")
        || host.contains("-airgap.")
        || host.contains("-airgap-")
    {
        Some("airgap")
    } else if host.contains(".cloud.")
        || host.starts_with("cloud.")
        || host.contains("-cloud.")
        || host.contains("-cloud-")
    {
        Some("cloud")
    } else {
        None
    }
}

fn crosses_edition_lane(candidate: &str, ui_proxy_origin: Option<&str>) -> bool {
    let Some(proxy) = ui_proxy_origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if !is_home_arpa_url(proxy) && is_home_arpa_url(candidate) {
        return true;
    }
    match (url_edition_lane(proxy), url_edition_lane(candidate)) {
        (Some(proxy_lane), Some(candidate_lane)) => proxy_lane != candidate_lane,
        _ => false,
    }
}

/// Derive the AI-Guard dashboard `/workspaces` return URL from a canonical
/// `https://ws-ai-guard.<domain>`, `https://ws-ai-guard-<suffix>`, or
/// `https://{workspace}.ws-ai-guard.<domain>` UI proxy origin.
pub(crate) fn derive_dashboard_return_url_from_ui_proxy_origin(
    ui_proxy_origin: &str,
) -> Option<String> {
    let normalized = normalize_ui_proxy_origin(ui_proxy_origin);
    let parsed = reqwest::Url::parse(&normalized).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let dashboard_host = if let Some(rest) = host.strip_prefix("ws-ai-guard.") {
        format!("ai-guard.{rest}")
    } else {
        let rest = host.strip_prefix("ws-ai-guard-")?;
        format!("ai-guard-{rest}")
    };
    let authority = match parsed.port() {
        Some(port) => format!("{dashboard_host}:{port}"),
        None => dashboard_host,
    };
    Some(format!("https://{authority}/workspaces"))
}

/// Resolve `UNLEASH_RETURN_URL` for a confined workspace worker (`R2-VIS-B-014`):
/// - Never leak an internal `.home.arpa` return URL into a pod served on a non-`.home.arpa`
///   (public/demo) `ui_proxy_origin`, and never cross editions (`cloud` vs `airgap` vs LAN).
/// - Deterministically derive `https://ai-guard.{cloud,airgap}.demo.ovpt.ai/workspaces` (or LAN
///   equivalent) when `stored_return_url` is absent or belongs to a different edition lane.
/// - Preserve explicit return URLs that stay on the same edition lane as `ui_proxy_origin`.
pub(crate) fn resolve_worker_return_url(
    stored_return_url: Option<&str>,
    ui_proxy_origin: Option<&str>,
) -> Option<String> {
    let derived = ui_proxy_origin.and_then(derive_dashboard_return_url_from_ui_proxy_origin);
    match stored_return_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(stored) if crosses_edition_lane(stored, ui_proxy_origin) => derived,
        Some(stored) => Some(stored.to_owned()),
        None => derived,
    }
}

/// Sanitize an explicit public AIFM origin (`aifm_public_url` / `UNLEASH_AIFM_PUBLIC_URL`).
/// Requires `https://`, no credentials/query/fragment, root path or `/skills`, and never an
/// `ai-guard` / `ws-ai-guard` hostname. Returns the canonical origin (`https://<host[:port]>`).
pub(crate) fn sanitize_aifm_public_url(raw: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let path = parsed.path().trim_end_matches('/');
    if !path.is_empty() && path != "/skills" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.is_empty()
        || host.starts_with("ai-guard.")
        || host.starts_with("ai-guard-")
        || host.starts_with("ws-ai-guard.")
        || host.starts_with("ws-ai-guard-")
    {
        return None;
    }
    let authority = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    Some(format!("https://{authority}"))
}

/// Derive the public AIFM base origin (`https://aifm.<lane>` or `https://aifm-<suffix>`) from
/// the workspace `ui_proxy_origin` (`ws-ai-guard.*` / `ws-ai-guard-*` / `ai-guard.*`).
/// Preserves the exact deployment lane (Cloud Demo, Airgap Demo, QA/DEV LAN) with zero
/// hardcoded domain and zero Cloud leak in Airgap (`FB-02`).
pub(crate) fn derive_aifm_public_url_from_ui_proxy_origin(ui_proxy_origin: &str) -> Option<String> {
    let normalized = ui_proxy_origin
        .trim()
        .strip_prefix(UI_PROXY_WORKSPACE_ORIGIN_TEMPLATE)
        .map(|suffix| format!("https://{suffix}"))
        .unwrap_or_else(|| ui_proxy_origin.trim().to_owned());
    let parsed = reqwest::Url::parse(&normalized).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let aifm_host = if let Some(rest) = host.strip_prefix("ws-ai-guard.") {
        format!("aifm.{rest}")
    } else if let Some(rest) = host.strip_prefix("ws-ai-guard-") {
        format!("aifm-{rest}")
    } else if let Some(rest) = host.strip_prefix("ai-guard.") {
        format!("aifm.{rest}")
    } else {
        let rest = host.strip_prefix("ai-guard-")?;
        format!("aifm-{rest}")
    };
    let authority = match parsed.port() {
        Some(port) => format!("{aifm_host}:{port}"),
        None => aifm_host,
    };
    Some(format!("https://{authority}"))
}

/// Resolve `UNLEASH_AIFM_PUBLIC_URL` for a confined workspace worker (`FB-02`):
/// - Uses an explicit sanitized override when configured, unless it would leak `.home.arpa`
///   onto a non-`.home.arpa` origin or leak `.cloud.` onto an `airgap` lane.
/// - Otherwise deterministically derives `https://aifm.<same-lane>` from `ui_proxy_origin`.
pub(crate) fn resolve_worker_aifm_public_url(
    configured_aifm_public_url: Option<&str>,
    ui_proxy_origin: Option<&str>,
) -> Option<String> {
    let derived = ui_proxy_origin.and_then(derive_aifm_public_url_from_ui_proxy_origin);
    if let Some(clean) = configured_aifm_public_url.and_then(sanitize_aifm_public_url) {
        if crosses_edition_lane(&clean, ui_proxy_origin) {
            return derived;
        }
        return Some(clean);
    }
    derived
}

/// Read a public PEM CA bundle from `path` (bounded <= 256 KiB), strictly refusing any PEM
/// containing private key material so only public trust anchors can be projected into worker Pods.
pub(crate) fn read_public_ca_pem_file(path: &Path) -> Option<String> {
    const MAX_CA_PEM_BYTES: u64 = 256 * 1024;
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_CA_PEM_BYTES {
        return None;
    }
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || !trimmed.contains("-----BEGIN CERTIFICATE-----")
        || !trimmed.contains("-----END CERTIFICATE-----")
        || trimmed.contains("PRIVATE KEY")
    {
        return None;
    }
    Some(format!("{trimmed}\n"))
}

/// Load the optional public GuardPort/platform CA bundle that workspace Pods need alongside their
/// client mTLS CA (`FB-01`: fixes TLS trust mismatch when GuardPort server cert is signed by the
/// cluster/platform CA rather than the worker client CA).
pub(crate) fn load_optional_workspace_guard_ca_pem() -> Option<String> {
    if let Ok(explicit) = std::env::var("AI_GUARD_WORKSPACE_GUARD_CA_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return read_public_ca_pem_file(Path::new(trimmed));
        }
    }
    for candidate in ["/run/ovtp-ca/ca.crt", "/etc/ssl/certs/ovtp-ca.crt"] {
        if let Some(pem) = read_public_ca_pem_file(Path::new(candidate)) {
            return Some(pem);
        }
    }
    None
}

/// Build the strictly Zero-Secret environment map injected into a persistent Unleash worker
/// (validated via `verify_worker_zero_llm_secrets` before emission).
pub fn build_zero_secret_worker_env(
    record: &PersistentWorkspaceRecordV1,
    ui_proxy_origin: Option<&str>,
) -> Result<BTreeMap<String, String>, String> {
    build_zero_secret_worker_env_with_aifm_public_url(record, ui_proxy_origin, None)
}

/// Same strictly Zero-Secret worker environment map as [`build_zero_secret_worker_env`],
/// allowing an optional explicit public AIFM origin (`UNLEASH_AIFM_PUBLIC_URL`, `FB-02`).
pub fn build_zero_secret_worker_env_with_aifm_public_url(
    record: &PersistentWorkspaceRecordV1,
    ui_proxy_origin: Option<&str>,
    aifm_public_url: Option<&str>,
) -> Result<BTreeMap<String, String>, String> {
    let mut env = BTreeMap::new();
    let (aifm_skills_url, models_catalog_url) =
        derive_aifm_internal_urls(&record.c14_relay_config.relay_url);
    env.insert("UNLEASH_MODE".into(), "persistent_confined_ui".into());
    env.insert("UNLEASH_WEB_BASE_PATH".into(), record.ui_base_path.clone());
    if let Some(origin) = ui_proxy_origin {
        env.insert(
            "UNLEASH_WEB_PUBLIC_ORIGIN".into(),
            derive_ui_proxy_origin(origin, record.workspace_id),
        );
    }
    env.insert(
        "UNLEASH_WEB_PORT".into(),
        record.c14_relay_config.internal_ui_port.to_string(),
    );
    env.insert("WORKSPACE_DIR".into(), DEFAULT_WORKSPACE_DIR.into());
    env.insert("UNLEASH_WORKSPACE_DIR".into(), DEFAULT_WORKSPACE_DIR.into());
    env.insert(
        "UNLEASH_STATE_DIR".into(),
        "/workspace/.unleash-state".into(),
    );
    env.insert("UNLEASH_SKILLS_DIR".into(), DEFAULT_SKILLS_DIR.into());
    env.insert("UNLEASH_AIFM_SKILLS_URL".into(), aifm_skills_url);
    if let Some(public_aifm) = resolve_worker_aifm_public_url(aifm_public_url, ui_proxy_origin) {
        env.insert("UNLEASH_AIFM_PUBLIC_URL".into(), public_aifm);
    }
    env.insert("UNLEASH_MODELS_CATALOG_URL".into(), models_catalog_url);
    env.insert("UNLEASH_EMBEDDED_IN_AIGUARD".into(), "true".into());
    env.insert("UNLEASH_ENTERPRISE_POLICY_LOCKED".into(), "true".into());
    env.insert(
        "UNLEASH_GUARD_URL".into(),
        record.c14_relay_config.guardport_url.clone(),
    );
    env.insert("UNLEASH_GUARD_MODE".into(), "required_fail_closed".into());
    env.insert(
        "UNLEASH_C14_RELAY_URL".into(),
        record.c14_relay_config.relay_url.clone(),
    );
    env.insert(
        "UNLEASH_MODEL_PROFILE".into(),
        record.c14_relay_config.model_profile_id.clone(),
    );
    if let Some(ret) = resolve_worker_return_url(
        record.c14_relay_config.return_url.as_deref(),
        ui_proxy_origin,
    ) {
        env.insert("UNLEASH_RETURN_URL".into(), ret);
    }
    env.insert(
        "AIGUARD_WORKSPACE_ID".into(),
        record.workspace_id.to_string(),
    );
    env.insert(
        "AIGUARD_WORKSPACE_GENERATION".into(),
        record.generation.max(1).to_string(),
    );
    env.insert("AIGUARD_TENANT_ID".into(), record.tenant_id.to_string());
    if let Some(dws_id) = record.data_workspace_id {
        env.insert("AIGUARD_DATA_WORKSPACE_ID".into(), dws_id.to_string());
    }
    if let Some(dws_slug) = &record.data_workspace_slug {
        env.insert("AIGUARD_DATA_WORKSPACE_SLUG".into(), dws_slug.clone());
    }
    env.insert(
        "AIGUARD_OWNER_PRINCIPAL_ID".into(),
        record.owner_principal_id.clone(),
    );
    env.insert(
        "AIGUARD_PROXY_AUTH_KEY_FILE".into(),
        "/run/secrets/ui-proxy-hmac.key".into(),
    );
    if record.c14_relay_config.relay_token.is_some() {
        env.insert(
            "UNLEASH_C14_RELAY_TOKEN_FILE".into(),
            "/run/secrets/c14-relay.token".into(),
        );
    }
    env.insert("TMPDIR".into(), "/tmp".into());

    let keys: Vec<&str> = env.keys().map(String::as_str).collect();
    verify_worker_zero_llm_secrets(&keys)
        .map_err(|deny| format!("worker env violates Zero-Secret policy: {deny:?}"))?;
    Ok(env)
}

/// gVisor `runsc` or a Kata `kata*` runtime registered in the Docker/Podman daemon, never the
/// daemon default (`runc`, `crun`).
pub(crate) fn is_sandboxed_docker_runtime(runtime: &str) -> bool {
    (runtime == "runsc" || runtime.starts_with("kata"))
        && runtime
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Build the structured `docker run` argv for a hardened persistent Unleash UI container.
/// Zero host shell, zero `-p` port publishing, sandboxed `--runtime`, `--read-only`,
/// `--cap-drop=ALL`, `no-new-privileges:true`, `--user 1000:1000`, verified `--internal`
/// network, dedicated volume.
pub fn build_docker_run_args(
    record: &PersistentWorkspaceRecordV1,
    internal_network: &str,
    runtime: &str,
    proxy_key_host_file: Option<&Path>,
    guard_creds_volume: Option<&str>,
    ui_proxy_origin: Option<&str>,
) -> Result<Vec<String>, String> {
    build_docker_run_args_with_workspace_creds(
        record,
        internal_network,
        runtime,
        proxy_key_host_file,
        guard_creds_volume,
        None,
        None,
        None,
        ui_proxy_origin,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_docker_run_args_with_workspace_creds(
    record: &PersistentWorkspaceRecordV1,
    internal_network: &str,
    runtime: &str,
    proxy_key_host_file: Option<&Path>,
    guard_creds_volume: Option<&str>,
    guard_token_host_file: Option<&Path>,
    guard_hmac_host_file: Option<&Path>,
    c14_relay_token_host_file: Option<&Path>,
    ui_proxy_origin: Option<&str>,
) -> Result<Vec<String>, String> {
    build_docker_run_args_with_workspace_creds_and_aifm(
        record,
        internal_network,
        runtime,
        proxy_key_host_file,
        guard_creds_volume,
        guard_token_host_file,
        guard_hmac_host_file,
        c14_relay_token_host_file,
        ui_proxy_origin,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_docker_run_args_with_workspace_creds_and_aifm(
    record: &PersistentWorkspaceRecordV1,
    internal_network: &str,
    runtime: &str,
    proxy_key_host_file: Option<&Path>,
    guard_creds_volume: Option<&str>,
    guard_token_host_file: Option<&Path>,
    guard_hmac_host_file: Option<&Path>,
    c14_relay_token_host_file: Option<&Path>,
    ui_proxy_origin: Option<&str>,
    aifm_public_url: Option<&str>,
) -> Result<Vec<String>, String> {
    if internal_network.trim().is_empty()
        || internal_network
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(
            "internal_network must be a non-empty verified --internal Docker network".into(),
        );
    }
    if !is_sandboxed_docker_runtime(runtime) {
        return Err("runtime must be runsc or kata* (daemon default runc refused)".into());
    }
    let env = build_zero_secret_worker_env_with_aifm_public_url(
        record,
        ui_proxy_origin,
        aifm_public_url,
    )?;
    let cpus = format!("{:.3}", f64::from(record.resources.cpu_millicores) / 1000.0);
    let mut args = vec![
        "run".to_owned(),
        "-d".to_owned(),
        "--pull=never".to_owned(),
        "--name".to_owned(),
        record.workload_name.clone(),
        "--read-only".to_owned(),
        "--cap-drop=ALL".to_owned(),
        "--security-opt=no-new-privileges:true".to_owned(),
        format!("--runtime={runtime}"),
        "--user".to_owned(),
        "1000:1000".to_owned(),
        "--pids-limit".to_owned(),
        record.resources.pids_limit.to_string(),
        "--memory".to_owned(),
        format!("{}m", record.resources.memory_mib),
        "--cpus".to_owned(),
        cpus,
        "--tmpfs".to_owned(),
        "/tmp:rw,noexec,nosuid,size=128m".to_owned(),
        "--network".to_owned(),
        internal_network.to_owned(),
        "--mount".to_owned(),
        format!("type=volume,src={},dst=/workspace", record.volume_name),
        "--label".to_owned(),
        format!("aiguard.tenant_id={}", record.tenant_id),
        "--label".to_owned(),
        format!("aiguard.workspace_id={}", record.workspace_id),
        "--label".to_owned(),
        format!("aiguard.owner_principal_id={}", record.owner_principal_id),
        "--label".to_owned(),
        "aiguard.managed=persistent-unleash-ui".to_owned(),
    ];
    if let Some(dws_id) = record.data_workspace_id {
        args.push("--label".to_owned());
        args.push(format!("ovpt.io/data-workspace-id={dws_id}"));
    }
    if let Some(key_file) = proxy_key_host_file {
        args.push("--mount".to_owned());
        args.push(format!(
            "type=bind,src={},dst=/run/secrets/ui-proxy-hmac.key,readonly",
            key_file.display()
        ));
    }
    if let Some(relay_tok_file) = c14_relay_token_host_file {
        args.push("--mount".to_owned());
        args.push(format!(
            "type=bind,src={},dst=/run/secrets/c14-relay.token,readonly",
            relay_tok_file.display()
        ));
    }
    if let Some(creds_vol) = guard_creds_volume {
        args.push("--mount".to_owned());
        args.push(format!(
            "type=volume,src={creds_vol},dst=/run/secrets/guardport,readonly"
        ));
        if let Some(token_file) = guard_token_host_file {
            args.push("--mount".to_owned());
            args.push(format!(
                "type=bind,src={},dst=/run/secrets/guardport/workspace-guard.token,readonly",
                token_file.display()
            ));
        }
        if let Some(hmac_file) = guard_hmac_host_file {
            args.push("--mount".to_owned());
            args.push(format!(
                "type=bind,src={},dst=/run/secrets/guardport/workspace-guard-hmac.key,readonly",
                hmac_file.display()
            ));
        }
    }
    for (k, v) in env {
        args.push("-e".to_owned());
        args.push(format!("{k}={v}"));
    }
    args.push(record.image_ref.clone());
    Ok(args)
}

/// Validate an explicit single-writer PVC access mode (`ReadWriteOncePod` or `ReadWriteOnce`).
pub fn is_valid_workspace_pvc_access_mode(mode: &str) -> bool {
    matches!(mode, PVC_ACCESS_MODE_RWOP | PVC_ACCESS_MODE_RWO)
}

const WORKSPACE_MANAGED_BY_KEY: &str = "app.kubernetes.io/managed-by";
const WORKSPACE_MANAGED_BY_VAL: &str = "ai-guard";
const WORKSPACE_COMPONENT_KEY: &str = "ai-guard.ovpt.io/component";
const WORKSPACE_COMPONENT_VAL: &str = "persistent-unleash-workspace";

/// Single authoritative label set shared by all four workspace resources (PVC,
/// NetworkPolicy, Secret, Pod) and by orphan reconciliation selectors.
pub fn build_kubernetes_workspace_labels(
    record: &PersistentWorkspaceRecordV1,
) -> serde_json::Map<String, Value> {
    let mut labels = serde_json::Map::from_iter([
        (
            WORKSPACE_MANAGED_BY_KEY.into(),
            json!(WORKSPACE_MANAGED_BY_VAL),
        ),
        (
            WORKSPACE_COMPONENT_KEY.into(),
            json!(WORKSPACE_COMPONENT_VAL),
        ),
        (
            "ai-guard.ovpt.io/tenant-id".into(),
            json!(record.tenant_id.to_string()),
        ),
        (
            "ai-guard.ovpt.io/workspace-id".into(),
            json!(record.workspace_id.to_string()),
        ),
    ]);
    if let Some(dws_id) = record.data_workspace_id {
        labels.insert(
            "ovpt.io/data-workspace-id".into(),
            json!(dws_id.to_string()),
        );
    }
    labels
}

/// Build the dedicated `ReadWriteOncePod` PVC manifest for a Kubernetes persistent workspace.
pub fn build_kubernetes_workspace_pvc(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    storage_class_name: &str,
) -> Value {
    build_kubernetes_workspace_pvc_with_access_mode(
        namespace,
        record,
        storage_class_name,
        PVC_ACCESS_MODE_RWOP,
    )
}

/// Build the dedicated PVC manifest for a Kubernetes persistent workspace with an explicit
/// single-writer access mode (`ReadWriteOncePod` default, or `ReadWriteOnce` for NFSv4.1
/// StorageClasses that reject `ReadWriteOncePod`). Any unsupported mode falls back fail-closed
/// to `ReadWriteOncePod`.
pub fn build_kubernetes_workspace_pvc_with_access_mode(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    storage_class_name: &str,
    access_mode: &str,
) -> Value {
    let effective_mode = if is_valid_workspace_pvc_access_mode(access_mode) {
        access_mode
    } else {
        PVC_ACCESS_MODE_RWOP
    };
    let labels = build_kubernetes_workspace_labels(record);
    json!({
        "apiVersion": "v1",
        "kind": "PersistentVolumeClaim",
        "metadata": {
            "name": record.volume_name,
            "namespace": namespace,
            "labels": Value::Object(labels)
        },
        "spec": {
            "accessModes": [effective_mode],
            "volumeMode": "Filesystem",
            "storageClassName": storage_class_name,
            "resources": {
                "requests": {
                    "storage": record.resources.storage_quantity()
                }
            }
        }
    })
}

/// Build the strict Kubernetes `NetworkPolicy` isolating a persistent Unleash UI Pod:
/// - Ingress: ONLY from `app: gateway` in namespace `ai-guard` on `internal_ui_port`.
/// - Egress: ONLY to GuardPort (`8443`), the AIFM workspace relay on `engine-v1` (`8447`), and
///   CoreDNS (`k8s-app: kube-dns` in `kube-system`, `53`).
pub fn build_kubernetes_workspace_network_policy(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
) -> Value {
    build_kubernetes_workspace_network_policy_for_peers(namespace, record, "ai-guard", "ovpt-aifm")
}

/// Same strict `NetworkPolicy` as [`build_kubernetes_workspace_network_policy`], parameterized by
/// the server-authoritative gateway and AIFM peer namespaces so isolated stacks (e.g.
/// `ai-guard-airgap` / `ovpt-aifm-airgap`) never receive cross-stack selectors.
///
/// CLD-011: Stack 2 Airgap namespaces (`*-airgap`) omit the L4 UDP/TCP 53 `kube-dns` egress rule
/// so CiliumClusterwideNetworkPolicy `ovtp-airgap-dns-l7` strictly governs internal DNS
/// (`**.cluster.local`, `*.*.k8s.home.arpa`) without an L4 wildcard bypass.
pub fn build_kubernetes_workspace_network_policy_for_peers(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    gateway_namespace: &str,
    aifm_namespace: &str,
) -> Value {
    let ui_port = record.c14_relay_config.internal_ui_port;
    let is_airgap = namespace.ends_with("-airgap")
        || gateway_namespace.ends_with("-airgap")
        || aifm_namespace.ends_with("-airgap");
    let np_labels = build_kubernetes_workspace_labels(record);
    let mut egress = vec![
        json!({
            "to": [
                {
                    "namespaceSelector": {
                        "matchLabels": {
                            "kubernetes.io/metadata.name": gateway_namespace
                        }
                    },
                    "podSelector": {
                        "matchLabels": {
                            "app": "gateway"
                        }
                    }
                }
            ],
            "ports": [
                { "protocol": "TCP", "port": 8443 }
            ]
        }),
        json!({
            "to": [
                {
                    "namespaceSelector": {
                        "matchLabels": {
                            "kubernetes.io/metadata.name": aifm_namespace
                        }
                    },
                    "podSelector": {
                        "matchLabels": {
                            "app.kubernetes.io/name": "engine-v1"
                        }
                    }
                }
            ],
            "ports": [
                { "protocol": "TCP", "port": 8447 }
            ]
        }),
    ];
    if !is_airgap {
        egress.push(json!({
            "to": [
                {
                    "namespaceSelector": {
                        "matchLabels": {
                            "kubernetes.io/metadata.name": "kube-system"
                        }
                    },
                    "podSelector": {
                        "matchLabels": {
                            "k8s-app": "kube-dns"
                        }
                    }
                }
            ],
            "ports": [
                { "protocol": "UDP", "port": 53 },
                { "protocol": "TCP", "port": 53 }
            ]
        }));
    }
    json!({
        "apiVersion": "networking.k8s.io/v1",
        "kind": "NetworkPolicy",
        "metadata": {
            "name": format!("{}-netpol", record.workload_name),
            "namespace": namespace,
            "labels": Value::Object(np_labels)
        },
        "spec": {
            "podSelector": {
                "matchLabels": {
                    "ai-guard.ovpt.io/workspace-id": record.workspace_id.to_string()
                }
            },
            "policyTypes": ["Ingress", "Egress"],
            "ingress": [
                {
                    "from": [
                        {
                            "namespaceSelector": {
                                "matchLabels": {
                                    "kubernetes.io/metadata.name": gateway_namespace
                                }
                            },
                            "podSelector": {
                                "matchLabels": {
                                    "app": "gateway"
                                }
                            }
                        }
                    ],
                    "ports": [
                        { "protocol": "TCP", "port": ui_port }
                    ]
                }
            ],
            "egress": egress
        }
    })
}

/// Kubernetes NetworkPolicies are a union: refuse the start when another policy that may
/// select the workspace Pod opens wildcard egress or a public `ipBlock` (fail-closed,
/// matching CDX-GUARD-007 / OPUS-032).
fn verify_workspace_network_policies(pod: &Value, policies: &Value) -> Result<(), String> {
    let pod_ns = pod["metadata"]["namespace"].as_str();
    let label = |key: &str| pod["metadata"]["labels"][key].as_str();
    let items = policies["items"]
        .as_array()
        .ok_or("NetworkPolicy list unavailable (fail-closed)")?;
    for policy in items {
        if let (Some(expected_ns), Some(item_ns)) =
            (pod_ns, policy["metadata"]["namespace"].as_str())
            && item_ns != expected_ns
        {
            continue;
        }
        let selector = &policy["spec"]["podSelector"];
        let selected = if !selector.is_object() {
            // Malformed selector fails closed as potentially matching.
            true
        } else {
            let labels_malformed = selector
                .get("matchLabels")
                .is_some_and(|v| !v.is_null() && !v.is_object())
                || selector
                    .get("matchLabels")
                    .and_then(Value::as_object)
                    .is_some_and(|map| map.values().any(|v| !v.is_string()));
            let exprs_malformed = selector
                .get("matchExpressions")
                .is_some_and(|v| !v.is_null() && !v.is_array());
            if labels_malformed || exprs_malformed {
                true
            } else {
                // `matchLabels: {k: v}` is the requirement `{key: k, operator: In, values: [v]}`.
                let from_labels = selector["matchLabels"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(key, value)| json!({ "key": key, "operator": "In", "values": [value] }));
                let from_exprs = selector["matchExpressions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .cloned();
                from_labels.chain(from_exprs).all(|expr| {
                    let Some(key) = expr["key"].as_str() else {
                        return true;
                    };
                    let value = label(key);
                    match expr["operator"].as_str() {
                        Some("In") => match expr["values"].as_array() {
                            Some(vs) => value.is_some_and(|v| vs.iter().any(|x| x == v)),
                            None => true,
                        },
                        Some("NotIn") => match expr["values"].as_array() {
                            Some(vs) => !value.is_some_and(|v| vs.iter().any(|x| x == v)),
                            None => true,
                        },
                        Some("Exists") => value.is_some(),
                        Some("DoesNotExist") => value.is_none(),
                        _ => true,
                    }
                })
            }
        };
        let egress = policy.pointer("/spec/egress");
        if selected
            && (network_policy_has_wildcard_egress(egress)
                || network_policy_has_public_ip_block(egress))
        {
            let name = policy["metadata"]["name"].as_str().unwrap_or("?");
            return Err(format!(
                "NetworkPolicy '{name}' may select the workspace Pod with wildcard or public ipBlock egress (fail-closed)"
            ));
        }
    }
    Ok(())
}

/// Build the hardened Kubernetes Pod manifest (PSS `restricted`, RuntimeClass verified,
/// Zero-Secret env, dedicated `/workspace` PVC, read-only mTLS + proxy-key mounts) with
/// default non-root UID/GID `1000:1000`.
#[allow(clippy::too_many_arguments)]
pub fn build_kubernetes_workspace_pod(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    service_account_name: &str,
    runtime_class_name: &str,
    mtls_secret_name: Option<&str>,
    proxy_key_secret_name: &str,
    ui_proxy_origin: Option<&str>,
) -> Result<Value, String> {
    build_kubernetes_workspace_pod_with_ids(
        namespace,
        record,
        service_account_name,
        runtime_class_name,
        mtls_secret_name,
        proxy_key_secret_name,
        ui_proxy_origin,
        1000,
        1000,
    )
}

/// Build the hardened Kubernetes Pod manifest with explicit non-root UID/GID (and matching
/// `fsGroup`). Useful when gVisor `directfs` mounts an NFSv4.1 PVC exported with a fixed
/// `mapall` non-root UID/GID (e.g. `3101:3001` or `3102:3002`), where a mismatched container
/// UID causes `directfs` `fchown` to fail with `EPERM`.
#[allow(clippy::too_many_arguments)]
pub fn build_kubernetes_workspace_pod_with_ids(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    service_account_name: &str,
    runtime_class_name: &str,
    mtls_secret_name: Option<&str>,
    proxy_key_secret_name: &str,
    ui_proxy_origin: Option<&str>,
    run_as_user: u32,
    run_as_group: u32,
) -> Result<Value, String> {
    build_kubernetes_workspace_pod_with_options(
        namespace,
        record,
        service_account_name,
        runtime_class_name,
        mtls_secret_name,
        proxy_key_secret_name,
        ui_proxy_origin,
        None,
        false,
        run_as_user,
        run_as_group,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_kubernetes_workspace_pod_with_options(
    namespace: &str,
    record: &PersistentWorkspaceRecordV1,
    service_account_name: &str,
    runtime_class_name: &str,
    mtls_secret_name: Option<&str>,
    proxy_key_secret_name: &str,
    ui_proxy_origin: Option<&str>,
    aifm_public_url: Option<&str>,
    include_guard_ca_cert: bool,
    run_as_user: u32,
    run_as_group: u32,
) -> Result<Value, String> {
    if run_as_user == 0 || run_as_group == 0 {
        return Err("workspace pod run_as_user and run_as_group must be non-root (> 0)".into());
    }
    let mut secret_refs = vec![proxy_key_secret_name];
    if let Some(mtls_secret) = mtls_secret_name {
        secret_refs.push(mtls_secret);
    }
    crate::secret_reload::ensure_zero_secret_worker_bindings(service_account_name, &secret_refs)?;
    if runtime_class_name.trim().is_empty()
        || !(runtime_class_name.eq_ignore_ascii_case("gvisor")
            || runtime_class_name.starts_with("kata"))
    {
        return Err(format!(
            "runtime_class_name '{runtime_class_name}' is not a qualified kernel-isolation class (gvisor/kata*)"
        ));
    }
    let env_map = build_zero_secret_worker_env_with_aifm_public_url(
        record,
        ui_proxy_origin,
        aifm_public_url,
    )?;
    let env_list: Vec<Value> = env_map
        .into_iter()
        .map(|(name, value)| json!({ "name": name, "value": value }))
        .collect();

    let mut volume_mounts = vec![
        json!({ "name": "workspace", "mountPath": "/workspace" }),
        json!({ "name": "tmp", "mountPath": "/tmp" }),
        json!({
            "name": "ui-proxy-hmac",
            "mountPath": "/run/secrets/ui-proxy-hmac.key",
            "subPath": "ui-proxy-hmac.key",
            "readOnly": true
        }),
    ];
    if record.c14_relay_config.relay_token.is_some() {
        volume_mounts.push(json!({
            "name": "ui-proxy-hmac",
            "mountPath": "/run/secrets/c14-relay.token",
            "subPath": "c14-relay.token",
            "readOnly": true
        }));
    }
    let mut volumes = vec![
        json!({
            "name": "workspace",
            "persistentVolumeClaim": { "claimName": record.volume_name }
        }),
        json!({
            "name": "tmp",
            "emptyDir": { "sizeLimit": "128Mi" }
        }),
        json!({
            "name": "ui-proxy-hmac",
            "secret": {
                "secretName": proxy_key_secret_name,
                "defaultMode": 256
            }
        }),
    ];
    if let Some(mtls_secret) = mtls_secret_name {
        let mut proxy_mtls_items = vec![
            json!({ "key": "workspace-guard.token", "path": "workspace-guard.token" }),
            json!({ "key": "workspace-guard-hmac.key", "path": "workspace-guard-hmac.key" }),
        ];
        if include_guard_ca_cert {
            proxy_mtls_items.push(json!({ "key": "guard-ca.crt", "path": "guard-ca.crt" }));
        }
        volume_mounts.push(json!({
            "name": "worker-mtls",
            "mountPath": "/run/secrets/mtls",
            "readOnly": true
        }));
        volumes.push(json!({
            "name": "worker-mtls",
            "projected": {
                "defaultMode": 256,
                "sources": [
                    {
                        "secret": {
                            "name": mtls_secret,
                            "items": [
                                { "key": "tls.crt", "path": "tls.crt" },
                                { "key": "tls.key", "path": "tls.key" },
                                { "key": "ca.crt", "path": "ca.crt" }
                            ]
                        }
                    },
                    {
                        "secret": {
                            "name": proxy_key_secret_name,
                            "items": proxy_mtls_items
                        }
                    }
                ]
            }
        }));
    }

    let pod_labels = build_kubernetes_workspace_labels(record);

    let cpu_request_m = record.resources.cpu_millicores.min(100);
    let memory_request_mi = record.resources.memory_mib.min(256);

    Ok(json!({
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": record.workload_name,
            "namespace": namespace,
            "labels": Value::Object(pod_labels)
        },
        "spec": {
            "serviceAccountName": service_account_name,
            "automountServiceAccountToken": false,
            "enableServiceLinks": false,
            "runtimeClassName": runtime_class_name,
            "restartPolicy": "Never",
            "terminationGracePeriodSeconds": 5,
            "securityContext": {
                "runAsNonRoot": true,
                "runAsUser": run_as_user,
                "runAsGroup": run_as_group,
                "fsGroup": run_as_group,
                "seccompProfile": { "type": "RuntimeDefault" }
            },
            "initContainers": [
                {
                    "name": "init-workspace-dirs",
                    "image": record.image_ref,
                    "imagePullPolicy": "IfNotPresent",
                    "command": [
                        "/usr/local/bin/unleash",
                        "runtime",
                        "init-workspace",
                        "--workspace-dir",
                        DEFAULT_WORKSPACE_DIR,
                        "--state-dir",
                        "/workspace/.unleash-state",
                        "--skills-dir",
                        DEFAULT_SKILLS_DIR
                    ],
                    "securityContext": {
                        "runAsNonRoot": true,
                        "runAsUser": run_as_user,
                        "runAsGroup": run_as_group,
                        "allowPrivilegeEscalation": false,
                        "readOnlyRootFilesystem": true,
                        "capabilities": { "drop": ["ALL"] },
                        "seccompProfile": { "type": "RuntimeDefault" }
                    },
                    "resources": {
                        "requests": {
                            "cpu": "25m",
                            "memory": "32Mi"
                        },
                        "limits": {
                            "cpu": "200m",
                            "memory": "128Mi",
                            "ephemeral-storage": "64Mi"
                        }
                    },
                    "volumeMounts": [
                        { "name": "workspace", "mountPath": "/workspace" },
                        { "name": "tmp", "mountPath": "/tmp" }
                    ]
                }
            ],
            "containers": [
                {
                    "name": "unleash-worker-ui",
                    "image": record.image_ref,
                    "imagePullPolicy": "IfNotPresent",
                    "ports": [
                        {
                            "name": "unleash-web",
                            "containerPort": record.c14_relay_config.internal_ui_port,
                            "protocol": "TCP"
                        }
                    ],
                    "readinessProbe": {
                        "tcpSocket": {
                            "port": record.c14_relay_config.internal_ui_port
                        },
                        "initialDelaySeconds": 1,
                        "periodSeconds": 1,
                        "timeoutSeconds": 2,
                        "failureThreshold": 45
                    },
                    "env": env_list,
                    "securityContext": {
                        "allowPrivilegeEscalation": false,
                        "readOnlyRootFilesystem": true,
                        "capabilities": { "drop": ["ALL"] }
                    },
                    "resources": {
                        "requests": {
                            "cpu": format!("{cpu_request_m}m"),
                            "memory": format!("{memory_request_mi}Mi")
                        },
                        "limits": {
                            "cpu": format!("{}m", record.resources.cpu_millicores),
                            "memory": format!("{}Mi", record.resources.memory_mib),
                            "ephemeral-storage": "512Mi"
                        }
                    },
                    "volumeMounts": volume_mounts
                }
            ],
            "volumes": volumes
        }
    }))
}

/// Errors returned by [`PersistentWorkspaceBackend`] runtime drivers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistentWorkspaceBackendError {
    pub message: String,
    pub retryable: bool,
}

impl PersistentWorkspaceBackendError {
    pub fn new(message: impl Into<String>, retryable: bool) -> Self {
        Self {
            message: message.into(),
            retryable,
        }
    }
}

impl fmt::Display for PersistentWorkspaceBackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PersistentWorkspaceBackendError {}

/// Validate that an archive filename strictly matches `ws-<uuid>-<unix_ts>-<uuid>.tar.gz`
/// with no path separators, traversal components, or non-ASCII characters.
pub fn validate_checkpoint_archive_name(
    name: &str,
) -> Result<&str, PersistentWorkspaceBackendError> {
    if name.is_empty()
        || name.len() > 160
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.is_ascii()
    {
        return Err(PersistentWorkspaceBackendError::new(
            "invalid checkpoint archive filename",
            false,
        ));
    }
    let Some(stem) = name
        .strip_prefix("ws-")
        .and_then(|s| s.strip_suffix(".tar.gz"))
    else {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint archive filename must match ws-<uuid>-<ts>-<uuid>.tar.gz",
            false,
        ));
    };
    // UUID is 36 ASCII chars (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`).
    // stem = <workspace_uuid:36>-<at>-<checkpoint_uuid:36>
    if stem.len() < 36 + 1 + 1 + 1 + 36 {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint archive filename truncated",
            false,
        ));
    }
    let bytes = stem.as_bytes();
    let ws_part = &stem[..36];
    let ckpt_part = &stem[stem.len() - 36..];
    if bytes[36] != b'-' || bytes[stem.len() - 37] != b'-' {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint archive filename delimiters invalid",
            false,
        ));
    }
    let at_part = &stem[37..stem.len() - 37];
    if Uuid::parse_str(ws_part).is_err()
        || Uuid::parse_str(ckpt_part).is_err()
        || at_part.parse::<i64>().is_err()
        || !at_part.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint archive filename components invalid",
            false,
        ));
    }
    Ok(name)
}

/// Validate a single-segment ASCII checkpoint output filename (no separators,
/// traversal, or leading dot) for backend-level capture writes.
fn validate_checkpoint_output_filename(
    name: &str,
) -> Result<&str, PersistentWorkspaceBackendError> {
    if name.is_empty()
        || name.len() > 160
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(PersistentWorkspaceBackendError::new(
            "invalid checkpoint output filename",
            false,
        ));
    }
    Ok(name)
}

/// Resolve and confine a single-segment output file strictly inside regular directory `root`.
/// Refuses symlinks, parent traversal, and unsafe filenames fail-closed.
fn confine_checkpoint_output_path(
    root: &Path,
    file_name: &str,
) -> Result<PathBuf, PersistentWorkspaceBackendError> {
    let valid_name = validate_checkpoint_output_filename(file_name)?;
    if root
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint directory must not contain parent traversal",
            false,
        ));
    }
    let meta = std::fs::symlink_metadata(root).map_err(|e| {
        PersistentWorkspaceBackendError::new(format!("checkpoint root stat: {e}"), true)
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint root must be a regular directory",
            false,
        ));
    }
    let canonical_root = std::fs::canonicalize(root).map_err(|e| {
        PersistentWorkspaceBackendError::new(format!("checkpoint root canonicalize: {e}"), true)
    })?;
    let candidate = canonical_root.join(valid_name);
    if candidate.parent() != Some(canonical_root.as_path())
        || !candidate.starts_with(&canonical_root)
    {
        return Err(PersistentWorkspaceBackendError::new(
            "checkpoint path escapes confined directory",
            false,
        ));
    }
    Ok(candidate)
}

/// Resolve and confine a checkpoint archive file strictly inside `root`.
/// Refuses symlinks, parent traversal, and non-matching archive filenames fail-closed.
pub fn confine_checkpoint_path(
    root: &Path,
    archive: &str,
) -> Result<PathBuf, PersistentWorkspaceBackendError> {
    let valid_name = validate_checkpoint_archive_name(archive)?;
    confine_checkpoint_output_path(root, valid_name)
}

// Checkpoint producers pipe only archive bytes. Diagnostics must not block their exit.
fn finish_checkpoint(
    child: &mut std::process::Child,
    path: &Path,
) -> Result<(String, u64), PersistentWorkspaceBackendError> {
    use PersistentWorkspaceBackendError as CaptureError;
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(CaptureError::new(
            "checkpoint output path contains parent traversal",
            false,
        ));
    }
    let Some(parent) = path.parent() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(CaptureError::new(
            "checkpoint output path missing parent directory",
            false,
        ));
    };
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(CaptureError::new(
            "checkpoint output filename must be valid UTF-8",
            false,
        ));
    };
    let confined_path = match confine_checkpoint_output_path(parent, file_name) {
        Ok(p) => p,
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
    };
    let output = std::fs::File::create_new(&confined_path);
    let created = output.is_ok();
    let copied = output.and_then(|file| {
        let stdout = child.stdout.take().ok_or(std::io::ErrorKind::BrokenPipe)?;
        crate::workspace::copy_checkpoint(stdout, file, MAX_WORKSPACE_SNAPSHOT_BYTES)
    });
    if !matches!(copied, Ok(Some(_))) {
        let _ = child.kill();
    }
    let failure = match (copied, child.wait()) {
        (Ok(Some(receipt)), Ok(status)) if status.success() => return Ok(receipt),
        (Ok(None), _) => CaptureError::new("checkpoint exceeds 64 MiB limit", false),
        (Err(e), _) | (_, Err(e)) => CaptureError::new(format!("checkpoint I/O: {e}"), true),
        _ => CaptureError::new("checkpoint tar exited non-zero", true),
    };
    if created {
        let _ = std::fs::remove_file(&confined_path);
    }
    Err(failure)
}

/// AUD-P5-AIGUARD-003: Structured report of orphaned Kubernetes persistent-workspace
/// resources (`aig-pw-*` Pods, PVCs, NetworkPolicies, and HMAC Secrets) discovered
/// during startup or periodic reconciliation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct K8sOrphanResourcesReport {
    pub orphan_pods: Vec<String>,
    pub orphan_pvcs: Vec<String>,
    pub orphan_network_policies: Vec<String>,
    pub orphan_secrets: Vec<String>,
    pub cleaned_network_policies: Vec<String>,
    pub cleaned_secrets: Vec<String>,
}

impl K8sOrphanResourcesReport {
    pub fn has_findings(&self) -> bool {
        !self.orphan_pods.is_empty()
            || !self.orphan_pvcs.is_empty()
            || !self.orphan_network_policies.is_empty()
            || !self.orphan_secrets.is_empty()
            || !self.cleaned_network_policies.is_empty()
            || !self.cleaned_secrets.is_empty()
    }
}

/// Runtime driver abstraction supporting Docker (local/Compose), Kubernetes (DEV/QA),
/// and deterministic in-process integration harnesses.
pub trait PersistentWorkspaceBackend: Send + Sync {
    /// Authoritative runtime kind served by this backend (`docker` or `kubernetes`).
    fn runtime_kind(&self) -> PersistentWorkspaceRuntimeKindV1 {
        PersistentWorkspaceRuntimeKindV1::Docker
    }

    /// Ensure persistent volume/PVC exists and launch the confined Unleash worker container/Pod.
    /// Returns the internal-only `http://<ip>:<port>` UI endpoint reachable ONLY by AI-Guard's proxy.
    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError>;

    /// Gracefully stop the container/Pod (`SIGTERM`) while keeping `/workspace` intact.
    fn pause_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<(), PersistentWorkspaceBackendError>;

    /// Produce a verified `.tar.gz` workspace snapshot and return `(sha256_hex, size_bytes)`.
    fn checkpoint_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError>;

    /// Immediately terminate and destroy the container/Pod; remove volume ONLY if `remove_volume == true`.
    /// Returns whether the volume was removed.
    fn kill_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError>;

    /// AUD-P5-AIGUARD-003: Scan the runtime namespace for orphaned workspace resources
    /// (`aig-pw-*`) not backed by any active workspace in `known_active_workspace_ids`.
    /// Dangling NetworkPolicies and HMAC Secrets with no active Pod are safely cleaned up;
    /// orphaned PVCs and Pods are reported without destructive data loss.
    fn scan_and_reconcile_orphans(
        &self,
        _known_active_workspace_ids: &std::collections::HashSet<Uuid>,
    ) -> Result<K8sOrphanResourcesReport, PersistentWorkspaceBackendError> {
        Ok(K8sOrphanResourcesReport::default())
    }

    fn scan_and_reconcile_orphans_with_context(
        &self,
        known_active_workspace_ids: &std::collections::HashSet<Uuid>,
        _retained_volume_workspace_ids: &std::collections::HashSet<Uuid>,
        _recheck_active: &(dyn Fn() -> std::collections::HashSet<Uuid> + Sync),
    ) -> Result<K8sOrphanResourcesReport, PersistentWorkspaceBackendError> {
        self.scan_and_reconcile_orphans(known_active_workspace_ids)
    }

    /// R2-VIS-B-014: Inspect a running workload and report `Ok(true)` when its live
    /// `UNLEASH_WEB_PUBLIC_ORIGIN` or `UNLEASH_RETURN_URL` environment diverges from the active
    /// gateway configuration (requiring clean Pod recreation while preserving the PVC).
    fn workload_env_diverges(
        &self,
        _record: &PersistentWorkspaceRecordV1,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        Ok(false)
    }
}

/// Real Docker CLI backend for hardened persistent Unleash UI containers.
pub struct DockerPersistentWorkspaceBackend {
    program: PathBuf,
    internal_network: String,
    runtime: String,
    key_dir: PathBuf,
    guard_creds_volume: Option<String>,
    ui_proxy_origin: Option<String>,
    aifm_public_url: Option<String>,
}

impl DockerPersistentWorkspaceBackend {
    pub fn new(
        program: PathBuf,
        internal_network: String,
        runtime: String,
        key_dir: PathBuf,
        guard_creds_volume: Option<String>,
    ) -> Self {
        Self {
            program,
            internal_network,
            runtime,
            key_dir,
            guard_creds_volume,
            ui_proxy_origin: None,
            aifm_public_url: None,
        }
    }

    pub fn with_ui_proxy_origin(mut self, ui_proxy_origin: Option<String>) -> Self {
        self.ui_proxy_origin = ui_proxy_origin;
        self
    }

    pub fn with_aifm_public_url(mut self, aifm_public_url: Option<String>) -> Self {
        self.aifm_public_url = aifm_public_url;
        self
    }

    fn verify_internal_network(&self) -> Result<(), PersistentWorkspaceBackendError> {
        let out = Command::new(&self.program)
            .args([
                "network",
                "inspect",
                "--format",
                "{{.Internal}}",
                &self.internal_network,
            ])
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(
                    format!("docker network inspect failed: {e}"),
                    true,
                )
            })?;
        if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != "true" {
            return Err(PersistentWorkspaceBackendError::new(
                format!(
                    "network '{}' is missing or not --internal (fail-closed)",
                    self.internal_network
                ),
                false,
            ));
        }
        Ok(())
    }

    fn write_private_workspace_file(
        &self,
        file_name: &str,
        bytes: &[u8],
    ) -> Result<PathBuf, PersistentWorkspaceBackendError> {
        std::fs::create_dir_all(&self.key_dir).map_err(|e| {
            PersistentWorkspaceBackendError::new(format!("create proxy key dir failed: {e}"), true)
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.key_dir, std::fs::Permissions::from_mode(0o700));
        }
        let path = self.key_dir.join(file_name);
        // Atomic replace via a private temp file so restarting a PAUSED workspace
        // (whose previous key file is 0o400 read-only) succeeds as non-root without
        // ever leaving a partially written or overly permissive key file on disk.
        let mut nonce = [0u8; 8];
        SystemRandom::new().fill(&mut nonce).map_err(|_| {
            PersistentWorkspaceBackendError::new("proxy key temp nonce CSPRNG failed", true)
        })?;
        let tmp_path = self
            .key_dir
            .join(format!("{file_name}.tmp.{}", hex::encode(nonce)));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path).map_err(|e| {
            PersistentWorkspaceBackendError::new(format!("create proxy key file failed: {e}"), true)
        })?;
        if let Err(e) = f.write_all(bytes).and_then(|()| f.sync_all()) {
            drop(f);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(PersistentWorkspaceBackendError::new(
                format!("write proxy key file failed: {e}"),
                true,
            ));
        }
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o400));
        }
        std::fs::rename(&tmp_path, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            PersistentWorkspaceBackendError::new(
                format!("replace proxy key file failed: {e}"),
                true,
            )
        })?;
        Ok(path)
    }

    fn write_proxy_key_file(
        &self,
        workspace_id: Uuid,
        key: &[u8],
    ) -> Result<PathBuf, PersistentWorkspaceBackendError> {
        self.write_private_workspace_file(
            &format!("ws-{workspace_id}.hmac.key"),
            hex::encode(key).as_bytes(),
        )
    }
}

impl PersistentWorkspaceBackend for DockerPersistentWorkspaceBackend {
    fn runtime_kind(&self) -> PersistentWorkspaceRuntimeKindV1 {
        PersistentWorkspaceRuntimeKindV1::Docker
    }

    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        self.verify_internal_network()?;
        let _ = Command::new(&self.program)
            .args([
                "volume",
                "create",
                "--label",
                &format!("aiguard.tenant_id={}", record.tenant_id),
                "--label",
                &format!("aiguard.workspace_id={}", record.workspace_id),
                &record.volume_name,
            ])
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(
                    format!("docker volume create failed: {e}"),
                    true,
                )
            })?;
        // Remove any stale stopped container of the same name before starting fresh on the volume.
        let _ = Command::new(&self.program)
            .args(["rm", "-f", &record.workload_name])
            .output();
        let key_path = self.write_proxy_key_file(record.workspace_id, proxy_hmac_key)?;
        let (guard_token_path, guard_hmac_path) = if self.guard_creds_volume.is_some() {
            let (ws_tok, ws_hmac) = derive_workspace_guard_credentials_for_generation(
                proxy_hmac_key,
                record.tenant_id,
                record.workspace_id,
                record.generation.max(1),
            )
            .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;
            let tok_p = self.write_private_workspace_file(
                &format!("ws-{}.guard.token", record.workspace_id),
                ws_tok.as_bytes(),
            )?;
            let hmac_p = self.write_private_workspace_file(
                &format!("ws-{}.guard.hmac.key", record.workspace_id),
                ws_hmac.as_bytes(),
            )?;
            (Some(tok_p), Some(hmac_p))
        } else {
            (None, None)
        };
        let c14_relay_token_path = match record.c14_relay_config.relay_token.as_deref() {
            Some(tok) => Some(self.write_private_workspace_file(
                &format!("ws-{}.c14-relay.token", record.workspace_id),
                tok.as_bytes(),
            )?),
            None => None,
        };
        let run_args = build_docker_run_args_with_workspace_creds_and_aifm(
            record,
            &self.internal_network,
            &self.runtime,
            Some(&key_path),
            self.guard_creds_volume.as_deref(),
            guard_token_path.as_deref(),
            guard_hmac_path.as_deref(),
            c14_relay_token_path.as_deref(),
            self.ui_proxy_origin.as_deref(),
            self.aifm_public_url.as_deref(),
        )
        .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;
        let out = Command::new(&self.program)
            .args(&run_args)
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(format!("docker run failed: {e}"), true)
            })?;
        if !out.status.success() {
            return Err(PersistentWorkspaceBackendError::new(
                format!(
                    "docker run failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
                true,
            ));
        }
        let ip_out = Command::new(&self.program)
            .args([
                "inspect",
                "--format",
                "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                &record.workload_name,
            ])
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(format!("docker inspect ip failed: {e}"), true)
            })?;
        let ip = String::from_utf8_lossy(&ip_out.stdout).trim().to_owned();
        if ip.is_empty() {
            return Err(PersistentWorkspaceBackendError::new(
                "started container has no internal network IP",
                true,
            ));
        }
        Ok(format!(
            "http://{ip}:{}",
            record.c14_relay_config.internal_ui_port
        ))
    }

    fn pause_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        let stop = Command::new(&self.program)
            .args(["stop", "-t", "5", &record.workload_name])
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(format!("docker stop failed: {e}"), true)
            })?;
        if !stop.status.success() {
            let stderr = String::from_utf8_lossy(&stop.stderr);
            if !stderr.contains("No such container") {
                return Err(PersistentWorkspaceBackendError::new(
                    format!("docker stop error: {}", stderr.trim()),
                    true,
                ));
            }
        }
        let _ = Command::new(&self.program)
            .args(["rm", "-f", &record.workload_name])
            .output();
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.guard.token", record.workspace_id)),
        );
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.guard.hmac.key", record.workspace_id)),
        );
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.c14-relay.token", record.workspace_id)),
        );
        Ok(())
    }

    fn checkpoint_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
        let mut child = Command::new(&self.program)
            .args([
                "exec",
                "-u",
                "1000:1000",
                &record.workload_name,
                "tar",
                "-czf",
                "-",
                "-C",
                "/workspace",
                ".",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(
                    format!("docker checkpoint exec failed: {e}"),
                    true,
                )
            })?;
        finish_checkpoint(&mut child, output_path)
    }

    fn kill_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        // An emergency stop is immediate: Podman's `rm -f` first waits a 10 s stop grace for PID 1,
        // so the workload is SIGKILLed first. A stopped or absent container makes this a no-op.
        let _ = Command::new(&self.program)
            .args(["kill", "--signal", "KILL", &record.workload_name])
            .output();
        let rm_out = Command::new(&self.program)
            .args(["rm", "-f", &record.workload_name])
            .output()
            .map_err(|e| {
                PersistentWorkspaceBackendError::new(
                    format!("docker rm -f spawn failed: {e}"),
                    true,
                )
            })?;
        if !rm_out.status.success() {
            let stderr = String::from_utf8_lossy(&rm_out.stderr).to_ascii_lowercase();
            if !stderr.contains("no such container") && !stderr.contains("not found") {
                return Err(PersistentWorkspaceBackendError::new(
                    format!(
                        "docker rm -f failed for {}: {}",
                        record.workload_name,
                        stderr.trim()
                    ),
                    true,
                ));
            }
        }
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.hmac.key", record.workspace_id)),
        );
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.guard.token", record.workspace_id)),
        );
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.guard.hmac.key", record.workspace_id)),
        );
        let _ = std::fs::remove_file(
            self.key_dir
                .join(format!("ws-{}.c14-relay.token", record.workspace_id)),
        );
        let mut removed = false;
        if remove_volume {
            let out = Command::new(&self.program)
                .args(["volume", "rm", "-f", &record.volume_name])
                .output()
                .map_err(|e| {
                    PersistentWorkspaceBackendError::new(
                        format!("docker volume rm failed: {e}"),
                        true,
                    )
                })?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
                if !stderr.contains("no such volume") && !stderr.contains("not found") {
                    return Err(PersistentWorkspaceBackendError::new(
                        format!(
                            "docker volume rm failed for {}: {}",
                            record.volume_name,
                            stderr.trim()
                        ),
                        true,
                    ));
                }
            }
            removed = true;
        }
        Ok(removed)
    }
}

const DEFAULT_K8S_POD_READY_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_K8S_POD_POLL_INTERVAL: Duration = Duration::from_millis(250);
const DEFAULT_K8S_POD_DELETE_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_K8S_VOLUME_RELEASE_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_K8S_CHECKPOINT_EXEC_TIMEOUT: Duration = Duration::from_secs(60);

/// CLD-077: provisioners carving volumes out of one shared export or node disk without
/// per-volume quota; `requests.storage` never bounds them in `capacity_enforcing_provisioners`.
pub(crate) const UNBOUNDED_VOLUME_PROVISIONERS: [&str; 4] = [
    "nfs.csi.k8s.io",
    "smb.csi.k8s.io",
    "k8s-sigs.io/nfs-subdir-external-provisioner",
    "rancher.io/local-path",
];

/// CLD-077 V0 dedicated-dataset label applied by cluster-admin (`ovtp-ops`) exclusively to
/// isolated workspace-only StorageClasses (e.g. `truenas-nfs-{dev,qa}-workspaces` on dedicated
/// ZFS refquota datasets, never the shared default `/persistent` class).
pub(crate) const WORKSPACE_PURPOSE_LABEL_KEY: &str = "ovtp.io/purpose";
pub(crate) const WORKSPACE_PURPOSE_LABEL_VALUE: &str = "ai-guard-workspaces";

/// Real Kubernetes persistent workspace backend enforcing PSS `restricted`,
/// `ReadWriteOncePod` PVC, strict `NetworkPolicy`, and verified `gvisor`/`kata*` RuntimeClass.
///
/// Communicates 100% natively over the pinned-TLS Rust Kubernetes API [`Transport`]
/// (REST + `v5.channel.k8s.io` WebSocket exec for checkpoints) with zero `kubectl` binary.
pub struct KubernetesPersistentWorkspaceBackend {
    transport: Arc<Transport>,
    namespace: String,
    storage_class_name: String,
    pvc_access_mode: String,
    capacity_enforcing_provisioners: Vec<String>,
    service_account_name: String,
    runtime_class_name: String,
    mtls_secret_name: Option<String>,
    ui_proxy_origin: Option<String>,
    aifm_public_url: Option<String>,
    guard_ca_cert_pem: Option<String>,
    gateway_namespace: String,
    aifm_namespace: String,
    workspace_run_as_user: u32,
    workspace_run_as_group: u32,
    ready_timeout: Duration,
    ready_poll_interval: Duration,
}

impl KubernetesPersistentWorkspaceBackend {
    pub(crate) fn from_transport(
        transport: Arc<Transport>,
        namespace: String,
        storage_class_name: String,
        service_account_name: String,
        runtime_class_name: String,
        mtls_secret_name: Option<String>,
    ) -> Self {
        Self {
            transport,
            namespace,
            storage_class_name,
            pvc_access_mode: PVC_ACCESS_MODE_RWOP.to_owned(),
            capacity_enforcing_provisioners: Vec::new(),
            service_account_name,
            runtime_class_name,
            mtls_secret_name,
            ui_proxy_origin: None,
            aifm_public_url: None,
            guard_ca_cert_pem: None,
            gateway_namespace: "ai-guard".to_owned(),
            aifm_namespace: "ovpt-aifm".to_owned(),
            workspace_run_as_user: 1000,
            workspace_run_as_group: 1000,
            ready_timeout: DEFAULT_K8S_POD_READY_TIMEOUT,
            ready_poll_interval: DEFAULT_K8S_POD_POLL_INTERVAL,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn connect(
        binding: &KubernetesAuthorityV1,
        credentials: KubernetesCredentials,
        namespace: String,
        storage_class_name: String,
        service_account_name: String,
        runtime_class_name: String,
        mtls_secret_name: Option<String>,
    ) -> KubernetesResult<Self> {
        binding.validate()?;
        if namespace != binding.namespace() {
            return Err(KubernetesError::InvalidAuthority);
        }
        let transport = Arc::new(Transport::new(binding, credentials)?);
        Ok(Self::from_transport(
            transport,
            namespace,
            storage_class_name,
            service_account_name,
            runtime_class_name,
            mtls_secret_name,
        ))
    }

    pub fn with_ui_proxy_origin(mut self, ui_proxy_origin: Option<String>) -> Self {
        self.ui_proxy_origin = ui_proxy_origin;
        self
    }

    pub fn with_aifm_public_url(mut self, aifm_public_url: Option<String>) -> Self {
        self.aifm_public_url = aifm_public_url;
        self
    }

    pub fn with_guard_ca_cert_pem(mut self, guard_ca_cert_pem: Option<String>) -> Self {
        self.guard_ca_cert_pem = guard_ca_cert_pem;
        self
    }

    pub fn with_pvc_access_mode(mut self, access_mode: Option<String>) -> Self {
        if let Some(mode) = access_mode
            && is_valid_workspace_pvc_access_mode(&mode)
        {
            self.pvc_access_mode = mode;
        }
        self
    }

    /// CLD-077: CSI provisioners vouched by the operator to enforce per-volume `requests.storage`
    /// capacity. Empty allows only cluster-admin dedicated workspace classes
    /// (`ovtp.io/purpose=ai-guard-workspaces`, non-default, erasing on delete).
    pub fn with_capacity_enforcing_provisioners(mut self, provisioners: Vec<String>) -> Self {
        self.capacity_enforcing_provisioners = provisioners;
        self
    }

    pub fn with_peer_namespaces(
        mut self,
        gateway_namespace: String,
        aifm_namespace: String,
    ) -> Self {
        self.gateway_namespace = gateway_namespace;
        self.aifm_namespace = aifm_namespace;
        self
    }

    pub fn with_workspace_uid_gid(
        mut self,
        run_as_user: Option<u32>,
        run_as_group: Option<u32>,
    ) -> Self {
        if let Some(uid) = run_as_user {
            self.workspace_run_as_user = uid;
        }
        if let Some(gid) = run_as_group {
            self.workspace_run_as_group = gid;
        }
        self
    }

    pub fn with_ready_timeouts(mut self, ready_timeout: Duration, poll_interval: Duration) -> Self {
        self.ready_timeout = ready_timeout.max(Duration::from_millis(50));
        self.ready_poll_interval = poll_interval.max(Duration::from_millis(5));
        self
    }

    /// R2-VIS-B-014 / FB-02: Compare a live workspace Pod's `UNLEASH_WEB_PUBLIC_ORIGIN`,
    /// `UNLEASH_RETURN_URL`, `UNLEASH_AIFM_PUBLIC_URL`, and `AIGUARD_WORKSPACE_GENERATION` env
    /// entries against the gateway's current expected values.
    pub fn pod_env_diverges(
        &self,
        pod_doc: &Value,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        let expected_env = build_zero_secret_worker_env_with_aifm_public_url(
            record,
            self.ui_proxy_origin.as_deref(),
            self.aifm_public_url.as_deref(),
        )
        .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;
        let containers = pod_doc["spec"]["containers"].as_array().ok_or_else(|| {
            PersistentWorkspaceBackendError::new(
                "existing workspace pod missing spec.containers",
                true,
            )
        })?;
        let container = containers
            .iter()
            .find(|c| c["name"].as_str() == Some("unleash-worker-ui"))
            .or_else(|| containers.first())
            .ok_or_else(|| {
                PersistentWorkspaceBackendError::new(
                    "existing workspace pod has no containers",
                    true,
                )
            })?;
        let mut actual_origin: Option<&str> = None;
        let mut actual_return_url: Option<&str> = None;
        let mut actual_aifm_public_url: Option<&str> = None;
        let mut actual_generation: Option<&str> = None;
        if let Some(env_list) = container["env"].as_array() {
            for entry in env_list {
                match entry["name"].as_str() {
                    Some("UNLEASH_WEB_PUBLIC_ORIGIN") => {
                        actual_origin = entry["value"].as_str();
                    }
                    Some("UNLEASH_RETURN_URL") => {
                        actual_return_url = entry["value"].as_str();
                    }
                    Some("UNLEASH_AIFM_PUBLIC_URL") => {
                        actual_aifm_public_url = entry["value"].as_str();
                    }
                    Some("AIGUARD_WORKSPACE_GENERATION") => {
                        actual_generation = entry["value"].as_str();
                    }
                    _ => {}
                }
            }
        }
        let expected_origin = expected_env
            .get("UNLEASH_WEB_PUBLIC_ORIGIN")
            .map(String::as_str);
        let expected_return_url = expected_env.get("UNLEASH_RETURN_URL").map(String::as_str);
        let expected_aifm_public_url = expected_env
            .get("UNLEASH_AIFM_PUBLIC_URL")
            .map(String::as_str);
        let expected_generation = expected_env
            .get("AIGUARD_WORKSPACE_GENERATION")
            .map(String::as_str);
        let guard_ca_missing = self.guard_ca_cert_pem.is_some()
            && self.mtls_secret_name.is_some()
            && !pod_doc["spec"]["volumes"].as_array().is_some_and(|vols| {
                vols.iter().any(|v| {
                    v["name"].as_str() == Some("worker-mtls")
                        && v["projected"]["sources"].as_array().is_some_and(|sources| {
                            sources.iter().any(|src| {
                                src["secret"]["items"].as_array().is_some_and(|items| {
                                    items
                                        .iter()
                                        .any(|it| it["key"].as_str() == Some("guard-ca.crt"))
                                })
                            })
                        })
                })
            });
        Ok(actual_origin != expected_origin
            || actual_return_url != expected_return_url
            || actual_aifm_public_url != expected_aifm_public_url
            || actual_generation != expected_generation
            || guard_ca_missing)
    }

    async fn workload_env_diverges_async(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        let pod_item = format!(
            "/api/v1/namespaces/{}/pods/{}",
            self.namespace, record.workload_name
        );
        let (status, pod_doc) = self
            .transport
            .get_json(&pod_item, MissionRequestPurpose::Observation)
            .await
            .map_err(|e| map_k8s_backend_err("get workspace pod for env reconcile", e))?;
        match status {
            200 => self.pod_env_diverges(&pod_doc, record),
            404 => Ok(true),
            other => Err(PersistentWorkspaceBackendError::new(
                format!("k8s get workspace pod returned HTTP {other}"),
                true,
            )),
        }
    }

    /// R2-VIS-B-014: Reconcile an existing persistent workspace Pod if its live
    /// `UNLEASH_WEB_PUBLIC_ORIGIN` or `UNLEASH_RETURN_URL` diverges from the active gateway
    /// origin. Recreates ONLY the Pod (keeping the persistent `/workspace` PVC intact) and
    /// returns `Ok(Some(new_endpoint))` when recreated, or `Ok(None)` when already aligned.
    pub fn reconcile_workspace_pod_if_env_diverges(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<Option<String>, PersistentWorkspaceBackendError> {
        if !self.run_async(self.workload_env_diverges_async(record))? {
            return Ok(None);
        }
        self.start_workspace(record, proxy_hmac_key).map(Some)
    }

    fn run_async<F>(&self, fut: F) -> F::Output
    where
        F: std::future::Future + Send,
        F::Output: Send,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => match handle.runtime_flavor() {
                tokio::runtime::RuntimeFlavor::MultiThread => {
                    tokio::task::block_in_place(|| handle.block_on(fut))
                }
                _ => std::thread::scope(|scope| {
                    scope
                        .spawn(|| {
                            tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()
                                .expect("build kubernetes workspace runtime")
                                .block_on(fut)
                        })
                        .join()
                        .expect("kubernetes workspace async bridge thread")
                }),
            },
            Err(_) => tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("build kubernetes workspace runtime")
                .block_on(fut),
        }
    }

    async fn upsert_merge_resource(
        &self,
        collection_path: &str,
        item_path: &str,
        kind: &str,
        manifest: &Value,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        match self.transport.post_json(collection_path, manifest).await {
            Ok((200..=202, _)) => Ok(()),
            Ok((409, _)) => match self.transport.patch_merge_json(item_path, manifest).await {
                Ok((200..=202, _)) => Ok(()),
                Ok((status, _)) => Err(PersistentWorkspaceBackendError::new(
                    format!("k8s patch {kind} returned HTTP {status}"),
                    true,
                )),
                Err(e) => Err(map_k8s_backend_err(&format!("patch {kind}"), e)),
            },
            Ok((status, _)) => Err(PersistentWorkspaceBackendError::new(
                format!("k8s create {kind} returned HTTP {status}"),
                true,
            )),
            Err(e) => Err(map_k8s_backend_err(&format!("create {kind}"), e)),
        }
    }

    async fn ensure_pvc_exists(
        &self,
        pvc_name: &str,
        manifest: &Value,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        let collection_path = format!(
            "/api/v1/namespaces/{}/persistentvolumeclaims",
            self.namespace
        );
        let item_path = format!("{collection_path}/{pvc_name}");
        match self.transport.post_json(&collection_path, manifest).await {
            Ok((200..=202, _)) => Ok(()),
            Ok((409, _)) => match self
                .transport
                .get_json(&item_path, MissionRequestPurpose::Mutation)
                .await
            {
                Ok((200, existing))
                    if existing["spec"]["storageClassName"]
                        == manifest["spec"]["storageClassName"]
                        && existing["spec"]["resources"]["requests"]["storage"]
                            == manifest["spec"]["resources"]["requests"]["storage"] =>
                {
                    Ok(())
                }
                Ok((200, existing))
                    if existing["spec"]["storageClassName"]
                        != manifest["spec"]["storageClassName"] =>
                {
                    Err(PersistentWorkspaceBackendError::new(
                        format!(
                            "existing pvc '{pvc_name}' is not on the configured StorageClass (fail-closed)"
                        ),
                        false,
                    ))
                }
                Ok((200, _)) => Err(PersistentWorkspaceBackendError::new(
                    format!(
                        "existing pvc '{pvc_name}' storage request differs from approved workspace storage_gib (fail-closed)"
                    ),
                    false,
                )),
                Ok((status, _)) => Err(PersistentWorkspaceBackendError::new(
                    format!("k8s get existing pvc returned HTTP {status}"),
                    true,
                )),
                Err(e) => Err(map_k8s_backend_err("get existing pvc", e)),
            },
            Ok((status, _)) => Err(PersistentWorkspaceBackendError::new(
                format!("k8s create pvc returned HTTP {status}"),
                true,
            )),
            Err(e) => Err(map_k8s_backend_err("create pvc", e)),
        }
    }

    async fn delete_ignore_not_found(
        &self,
        item_path: &str,
        kind: &str,
        grace_period_seconds: Option<u64>,
    ) -> Result<u16, PersistentWorkspaceBackendError> {
        let mut body = json!({
            "apiVersion": "v1",
            "kind": "DeleteOptions"
        });
        if let Some(grace) = grace_period_seconds {
            body["gracePeriodSeconds"] = json!(grace);
        }
        let status = self
            .transport
            .delete_json_with_body(item_path, &body)
            .await
            .map_err(|e| map_k8s_backend_err(&format!("delete {kind}"), e))?;
        if matches!(status, 200 | 202 | 404) {
            Ok(status)
        } else {
            Err(PersistentWorkspaceBackendError::new(
                format!("k8s delete {kind} returned HTTP {status}"),
                true,
            ))
        }
    }

    /// CLD-087: deletes the claim ONLY if its StorageClass AND its PersistentVolume erase the data,
    /// then answers `true` once the bound PersistentVolume is confirmed gone. Uses least-privilege
    /// `GET /api/v1/persistentvolumes/{pv_name}` when `pvc.spec.volumeName` is known (matching V0
    /// `ovtp-ops` RBAC), falling back to `LIST /api/v1/persistentvolumes` only if needed. Any
    /// retained, archived, or unreadable class/PV keeps the PVC bound and answers `false`.
    async fn erase_volume(
        &self,
        pvc_item: &str,
        claim: &str,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        let (status, pvc) = self
            .transport
            .get_json(pvc_item, MissionRequestPurpose::Mutation)
            .await
            .map_err(|e| map_k8s_backend_err("get pvc", e))?;
        let mut bound_pv_name: Option<String> = None;
        if status == 200 {
            let class = pvc["spec"]["storageClassName"].as_str().unwrap_or_default();
            if class.is_empty() {
                return Ok(false);
            }
            let class_item = format!("/apis/storage.k8s.io/v1/storageclasses/{class}");
            match self
                .transport
                .get_json(&class_item, MissionRequestPurpose::Mutation)
                .await
            {
                Ok((200, sc)) if storage_class_erases(&sc) => {}
                _ => return Ok(false),
            }
            let pv_name = pvc["spec"]["volumeName"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains(".."))
                .map(str::to_owned);
            if let Some(ref name) = pv_name {
                let pv_item = format!("/api/v1/persistentvolumes/{name}");
                match self
                    .transport
                    .get_json(&pv_item, MissionRequestPurpose::Observation)
                    .await
                {
                    Ok((200, pv)) => {
                        let claim_ref = &pv["spec"]["claimRef"];
                        let ref_matches = !claim_ref.is_object()
                            || (claim_ref["namespace"] == self.namespace.as_str()
                                && claim_ref["name"] == claim);
                        if !ref_matches || !volume_erases(&pv) {
                            return Ok(false);
                        }
                        bound_pv_name = Some(name.clone());
                    }
                    Ok((404, _)) => {
                        bound_pv_name = Some(name.clone());
                    }
                    _ => {
                        let volumes = self.claim_volumes(claim).await;
                        if !volumes.is_some_and(|pvs| pvs.iter().all(volume_erases)) {
                            return Ok(false);
                        }
                    }
                }
            } else {
                let volumes = self.claim_volumes(claim).await;
                if !volumes.is_some_and(|pvs| pvs.iter().all(volume_erases)) {
                    return Ok(false);
                }
            }
            self.delete_ignore_not_found(pvc_item, "pvc", None).await?;
        }
        let released = async {
            if let Some(ref name) = bound_pv_name {
                let pv_item = format!("/api/v1/persistentvolumes/{name}");
                loop {
                    match self
                        .transport
                        .get_json(&pv_item, MissionRequestPurpose::Observation)
                        .await
                    {
                        Ok((404, _)) => return true,
                        Ok((200, _)) => tokio::time::sleep(self.ready_poll_interval).await,
                        _ => return false,
                    }
                }
            }
            while let Some(pvs) = self.claim_volumes(claim).await {
                if pvs.is_empty() {
                    return true;
                }
                tokio::time::sleep(self.ready_poll_interval).await;
            }
            false
        };
        let wait = tokio::time::timeout(DEFAULT_K8S_VOLUME_RELEASE_WAIT_TIMEOUT, released);
        Ok(wait.await.unwrap_or(false))
    }

    /// PersistentVolumes holding `claim` in this namespace, `None` when the list cannot be read.
    async fn claim_volumes(&self, claim: &str) -> Option<Vec<Value>> {
        let Ok((200, pvs)) = self
            .transport
            .get_json(
                "/api/v1/persistentvolumes",
                MissionRequestPurpose::Observation,
            )
            .await
        else {
            return None;
        };
        let holds_claim = |pv: &&Value| {
            let claim_ref = &pv["spec"]["claimRef"];
            claim_ref["namespace"] == self.namespace.as_str() && claim_ref["name"] == claim
        };
        let items = pvs["items"].as_array()?;
        Some(items.iter().filter(holds_claim).cloned().collect())
    }

    async fn start_workspace_async(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        // 1. Verify qualified RuntimeClass exists on cluster with kernel-isolation handler.
        let rc_path = format!(
            "/apis/node.k8s.io/v1/runtimeclasses/{}",
            self.runtime_class_name
        );
        let (rc_status, rc_doc) = self
            .transport
            .get_json(&rc_path, MissionRequestPurpose::Mutation)
            .await
            .map_err(|e| map_k8s_backend_err("get runtimeclass", e))?;
        if rc_status == 404 {
            return Err(PersistentWorkspaceBackendError::new(
                format!(
                    "RuntimeClass '{}' not found on cluster (fail-closed)",
                    self.runtime_class_name
                ),
                false,
            ));
        }
        let handler = rc_doc["handler"].as_str().unwrap_or("").trim();
        if !is_qualified_kernel_isolation_handler(handler) {
            return Err(PersistentWorkspaceBackendError::new(
                format!(
                    "RuntimeClass '{}' handler '{handler}' is not a qualified gVisor/Kata runtime (fail-closed)",
                    self.runtime_class_name
                ),
                false,
            ));
        }

        // 1b. CLD-077: Fail-closed StorageClass gate BEFORE any Secret/PVC/NetPol/Pod mutation.
        // Refuse default cluster classes, unreadable/missing classes, and shared-export classes
        // unless either (a) provisioner is explicitly allowlisted in capacity_enforcing_provisioners
        // or (b) cluster-admin labelled the class `ovtp.io/purpose=ai-guard-workspaces` on a
        // dedicated erasing dataset (e.g. `truenas-nfs-{dev,qa}-workspaces` with ZFS refquota).
        let sc_path = format!(
            "/apis/storage.k8s.io/v1/storageclasses/{}",
            self.storage_class_name
        );
        let (sc_status, sc_doc) = self
            .transport
            .get_json(&sc_path, MissionRequestPurpose::Mutation)
            .await
            .map_err(|e| map_k8s_backend_err("get storageclass", e))?;
        let provisioner = sc_doc["provisioner"].as_str().unwrap_or("");
        let is_default = is_default_storage_class(&sc_doc);
        let vouched_provisioner = !provisioner.is_empty()
            && self
                .capacity_enforcing_provisioners
                .iter()
                .any(|p| p == provisioner);
        let dedicated_workspace_class = storage_class_dedicated_workspace(&sc_doc);
        if sc_status != 200 || is_default || !(vouched_provisioner || dedicated_workspace_class) {
            return Err(PersistentWorkspaceBackendError::new(
                format!(
                    "StorageClass '{}' (status={sc_status}, default={is_default}, provisioner='{provisioner}') is not an isolated workspace StorageClass (fail-closed)",
                    self.storage_class_name
                ),
                false,
            ));
        }

        // 2. Build manifests and verify OPUS-032 additive NetworkPolicy guard BEFORE any mutation.
        let secret_name = format!("{}-hmac", record.workload_name);
        let encoded_key = base64::engine::general_purpose::STANDARD
            .encode(hex::encode(proxy_hmac_key).as_bytes());
        let (ws_guard_token, ws_guard_hmac_key) =
            derive_workspace_guard_credentials_for_generation(
                proxy_hmac_key,
                record.tenant_id,
                record.workspace_id,
                record.generation.max(1),
            )
            .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;
        let encoded_ws_guard_token =
            base64::engine::general_purpose::STANDARD.encode(ws_guard_token.as_bytes());
        let encoded_ws_guard_hmac =
            base64::engine::general_purpose::STANDARD.encode(ws_guard_hmac_key.as_bytes());
        let mut secret_data = serde_json::Map::from_iter([
            ("ui-proxy-hmac.key".into(), json!(encoded_key)),
            (
                "workspace-guard.token".into(),
                json!(encoded_ws_guard_token),
            ),
            (
                "workspace-guard-hmac.key".into(),
                json!(encoded_ws_guard_hmac),
            ),
        ]);
        if let Some(relay_tok) = record.c14_relay_config.relay_token.as_deref() {
            secret_data.insert(
                "c14-relay.token".into(),
                json!(base64::engine::general_purpose::STANDARD.encode(relay_tok.as_bytes())),
            );
        }
        if let Some(ca_pem) = self.guard_ca_cert_pem.as_deref() {
            secret_data.insert(
                "guard-ca.crt".into(),
                json!(base64::engine::general_purpose::STANDARD.encode(ca_pem.as_bytes())),
            );
        }
        let secret_manifest = json!({
            "apiVersion": "v1",
            "kind": "Secret",
            "metadata": {
                "name": &secret_name,
                "namespace": &self.namespace,
                "labels": Value::Object(build_kubernetes_workspace_labels(record))
            },
            "type": "Opaque",
            "data": Value::Object(secret_data)
        });
        let pvc = build_kubernetes_workspace_pvc_with_access_mode(
            &self.namespace,
            record,
            &self.storage_class_name,
            &self.pvc_access_mode,
        );
        let netpol = build_kubernetes_workspace_network_policy_for_peers(
            &self.namespace,
            record,
            &self.gateway_namespace,
            &self.aifm_namespace,
        );
        let pod = build_kubernetes_workspace_pod_with_options(
            &self.namespace,
            record,
            &self.service_account_name,
            &self.runtime_class_name,
            self.mtls_secret_name.as_deref(),
            &secret_name,
            self.ui_proxy_origin.as_deref(),
            self.aifm_public_url.as_deref(),
            self.guard_ca_cert_pem.is_some(),
            self.workspace_run_as_user,
            self.workspace_run_as_group,
        )
        .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;

        let np_collection = format!(
            "/apis/networking.k8s.io/v1/namespaces/{}/networkpolicies",
            self.namespace
        );
        let (np_status, policies) = self
            .transport
            .get_json(&np_collection, MissionRequestPurpose::Mutation)
            .await
            .map_err(|e| map_k8s_backend_err("list networkpolicies", e))?;
        if np_status != 200 {
            return Err(PersistentWorkspaceBackendError::new(
                format!("k8s list networkpolicies returned HTTP {np_status}"),
                true,
            ));
        }
        verify_workspace_network_policies(&pod, &policies)
            .map_err(|e| PersistentWorkspaceBackendError::new(e, false))?;

        // 3. Apply Secret, PVC, and per-workspace NetworkPolicy via POST / merge-PATCH.
        let sec_collection = format!("/api/v1/namespaces/{}/secrets", self.namespace);
        let sec_item = format!("{sec_collection}/{secret_name}");
        self.upsert_merge_resource(&sec_collection, &sec_item, "secret", &secret_manifest)
            .await?;

        self.ensure_pvc_exists(&record.volume_name, &pvc).await?;

        let np_name = format!("{}-netpol", record.workload_name);
        let np_item = format!("{np_collection}/{np_name}");
        self.upsert_merge_resource(&np_collection, &np_item, "networkpolicy", &netpol)
            .await?;

        // 4. Delete any stale Pod of the same workload name and wait until gone before recreating.
        let pod_collection = format!("/api/v1/namespaces/{}/pods", self.namespace);
        let pod_item = format!("{pod_collection}/{}", record.workload_name);
        let del_status = self
            .delete_ignore_not_found(&pod_item, "pod", Some(0))
            .await?;
        if del_status != 404 {
            let wait_gone_deadline =
                tokio::time::Instant::now() + DEFAULT_K8S_POD_DELETE_WAIT_TIMEOUT;
            loop {
                let (st, _) = self
                    .transport
                    .get_json(&pod_item, MissionRequestPurpose::Mutation)
                    .await
                    .map_err(|e| map_k8s_backend_err("wait pod deleted", e))?;
                if st == 404 {
                    break;
                }
                if tokio::time::Instant::now() >= wait_gone_deadline {
                    return Err(PersistentWorkspaceBackendError::new(
                        "previous workspace pod still terminating",
                        true,
                    ));
                }
                tokio::time::sleep(self.ready_poll_interval).await;
            }
        }

        // Create Pod (brief retry if apiserver reports 409 immediately after delete).
        // On creation failure, best-effort rollback the newly applied per-workspace
        // NetworkPolicy and HMAC Secret so failed starts leave zero control-plane leaks.
        let mut create_err: Option<PersistentWorkspaceBackendError> = None;
        let mut created = false;
        for attempt in 0..4 {
            match self.transport.post_json(&pod_collection, &pod).await {
                Ok((200..=202, _)) => {
                    created = true;
                    break;
                }
                Ok((409, _)) if attempt < 3 => {
                    tokio::time::sleep(self.ready_poll_interval).await;
                }
                Ok((status, _)) => {
                    create_err = Some(PersistentWorkspaceBackendError::new(
                        format!("k8s create pod returned HTTP {status}"),
                        true,
                    ));
                    break;
                }
                Err(e) => {
                    create_err = Some(map_k8s_backend_err("create pod", e));
                    break;
                }
            }
        }
        if !created {
            let _ = self
                .delete_ignore_not_found(&np_item, "networkpolicy", None)
                .await;
            let _ = self
                .delete_ignore_not_found(&sec_item, "secret", None)
                .await;
            return Err(create_err.unwrap_or_else(|| {
                PersistentWorkspaceBackendError::new("k8s create pod conflicted repeatedly", true)
            }));
        }

        // 5. OPUS-038: Wait until Pod condition Ready=True AND a valid `.status.podIP` is assigned.
        let ready_deadline = tokio::time::Instant::now() + self.ready_timeout;
        loop {
            let (st, pod_doc) = self
                .transport
                .get_json(&pod_item, MissionRequestPurpose::Observation)
                .await
                .map_err(|e| map_k8s_backend_err("get pod status", e))?;
            if st == 200 {
                let phase = pod_doc["status"]["phase"].as_str().unwrap_or("");
                if matches!(phase, "Failed" | "Succeeded") {
                    return Err(PersistentWorkspaceBackendError::new(
                        format!("workspace pod terminated unexpectedly in phase '{phase}'"),
                        true,
                    ));
                }
                let is_ready = pod_doc["status"]["conditions"]
                    .as_array()
                    .is_some_and(|conds| {
                        conds.iter().any(|c| {
                            c["type"].as_str() == Some("Ready")
                                && c["status"].as_str() == Some("True")
                        })
                    });
                let pod_ip = pod_doc["status"]["podIP"].as_str().unwrap_or("").trim();
                if is_ready && !pod_ip.is_empty() && pod_ip.parse::<IpAddr>().is_ok() {
                    return Ok(format!(
                        "http://{pod_ip}:{}",
                        record.c14_relay_config.internal_ui_port
                    ));
                }
            }
            if tokio::time::Instant::now() >= ready_deadline {
                return Err(PersistentWorkspaceBackendError::new(
                    "workspace pod not Ready with podIP before timeout",
                    true,
                ));
            }
            tokio::time::sleep(self.ready_poll_interval).await;
        }
    }
}

fn is_default_storage_class(class: &Value) -> bool {
    let ann = &class["metadata"]["annotations"];
    [
        "storageclass.kubernetes.io/is-default-class",
        "storageclass.beta.kubernetes.io/is-default-class",
    ]
    .iter()
    .any(|key| {
        ann[key]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case("true"))
    })
}

/// `reclaimPolicy: Delete`, and no `onDelete` (read first) or `archiveOnDelete` that keeps or
/// archives the directory; nfs-subdir-external-provisioner archives when neither is set.
fn storage_class_erases(class: &Value) -> bool {
    let param = |key: &str| class["parameters"][key].as_str();
    class["reclaimPolicy"] == "Delete"
        && match (param("onDelete"), param("archiveOnDelete")) {
            (Some(on_delete), _) => on_delete.eq_ignore_ascii_case("delete"),
            (None, Some(archive)) => archive.eq_ignore_ascii_case("false"),
            (None, None) => !class["provisioner"]
                .as_str()
                .is_some_and(|p| p.contains("nfs-subdir")),
        }
}

/// CLD-077 V0 dedicated-dataset gate: non-default StorageClass carrying the cluster-admin label
/// `ovtp.io/purpose=ai-guard-workspaces` AND erasing on delete (never shared `/persistent`).
fn storage_class_dedicated_workspace(class: &Value) -> bool {
    !is_default_storage_class(class)
        && class["metadata"]["labels"][WORKSPACE_PURPOSE_LABEL_KEY].as_str()
            == Some(WORKSPACE_PURPOSE_LABEL_VALUE)
        && storage_class_erases(class)
}

/// The policy fixed when the volume was provisioned: `persistentVolumeReclaimPolicy: Delete`, and
/// no `retain` or `archive` that csi-driver-nfs kept as the last `#` field of the volumeHandle.
fn volume_erases(pv: &Value) -> bool {
    let spec = &pv["spec"];
    let handle = spec["csi"]["volumeHandle"].as_str().unwrap_or_default();
    let on_delete = handle.rsplit('#').next().map(str::to_ascii_lowercase);
    spec["persistentVolumeReclaimPolicy"] == "Delete"
        && !matches!(on_delete.as_deref(), Some("retain" | "archive"))
}

fn map_k8s_backend_err(op: &str, err: KubernetesError) -> PersistentWorkspaceBackendError {
    let retryable = !matches!(
        err,
        KubernetesError::InvalidAuthority
            | KubernetesError::InvalidCredentials
            | KubernetesError::ApiRejected(400 | 401 | 403 | 404 | 422)
    );
    PersistentWorkspaceBackendError::new(format!("k8s {op} failed: {err}"), retryable)
}

impl PersistentWorkspaceBackend for KubernetesPersistentWorkspaceBackend {
    fn runtime_kind(&self) -> PersistentWorkspaceRuntimeKindV1 {
        PersistentWorkspaceRuntimeKindV1::Kubernetes
    }

    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        self.run_async(self.start_workspace_async(record, proxy_hmac_key))
    }

    fn pause_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        let pod_item = format!(
            "/api/v1/namespaces/{}/pods/{}",
            self.namespace, record.workload_name
        );
        let sec_item = format!(
            "/api/v1/namespaces/{}/secrets/{}-hmac",
            self.namespace, record.workload_name
        );
        self.run_async(async {
            let _ = self
                .delete_ignore_not_found(&pod_item, "pod", Some(5))
                .await?;
            // CLDB-194 / CLDB-114: Purge per-workspace Secret (proxy HMAC, workspace GuardPort
            // token/key, and optional C14 relay token) on pause; `start_workspace` recreates it.
            let _ = self
                .delete_ignore_not_found(&sec_item, "secret", None)
                .await?;
            Ok(())
        })
    }

    fn checkpoint_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
        self.run_async(async {
            self.transport
                .exec_pod_stdout_to_file(
                    &self.namespace,
                    &record.workload_name,
                    "unleash-worker-ui",
                    &["tar", "-czf", "-", "-C", "/workspace", "."],
                    output_path,
                    MAX_WORKSPACE_SNAPSHOT_BYTES,
                    DEFAULT_K8S_CHECKPOINT_EXEC_TIMEOUT,
                )
                .await
                .map_err(|err| match err {
                    ExecPodError::ExceedsLimit => PersistentWorkspaceBackendError::new(
                        "checkpoint exceeds 64 MiB limit",
                        false,
                    ),
                    ExecPodError::NonZeroExit => {
                        PersistentWorkspaceBackendError::new("checkpoint tar exited non-zero", true)
                    }
                    ExecPodError::InvalidRequest => PersistentWorkspaceBackendError::new(
                        "invalid checkpoint exec request",
                        false,
                    ),
                    ExecPodError::OutputCreate(msg) | ExecPodError::Io(msg) => {
                        PersistentWorkspaceBackendError::new(format!("checkpoint I/O: {msg}"), true)
                    }
                    ExecPodError::Protocol(msg) => PersistentWorkspaceBackendError::new(
                        format!("checkpoint exec protocol: {msg}"),
                        true,
                    ),
                    ExecPodError::Transport(e) => map_k8s_backend_err("exec checkpoint", e),
                })
        })
    }

    fn kill_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        let pod_item = format!(
            "/api/v1/namespaces/{}/pods/{}",
            self.namespace, record.workload_name
        );
        let np_item = format!(
            "/apis/networking.k8s.io/v1/namespaces/{}/networkpolicies/{}-netpol",
            self.namespace, record.workload_name
        );
        let sec_item = format!(
            "/api/v1/namespaces/{}/secrets/{}-hmac",
            self.namespace, record.workload_name
        );
        let pvc_item = format!(
            "/api/v1/namespaces/{}/persistentvolumeclaims/{}",
            self.namespace, record.volume_name
        );
        self.run_async(async {
            // AUD-P5-AIGUARD-011: Attempt best-effort cleanup of EVERY K8s resource
            // (Pod, NetworkPolicy, Secret, and optional PVC) without short-circuiting
            // on the first failure so NetworkPolicy/Secret never leak when delete_pod fails.
            let mut failures: Vec<String> = Vec::new();
            if let Err(err) = self
                .delete_ignore_not_found(&pod_item, "pod", Some(0))
                .await
            {
                failures.push(format!("pod: {err}"));
            }
            if let Err(err) = self
                .delete_ignore_not_found(&np_item, "networkpolicy", None)
                .await
            {
                failures.push(format!("networkpolicy: {err}"));
            }
            if let Err(err) = self
                .delete_ignore_not_found(&sec_item, "secret", None)
                .await
            {
                failures.push(format!("secret: {err}"));
            }
            let erased = if remove_volume {
                match self.erase_volume(&pvc_item, &record.volume_name).await {
                    Ok(v) => v,
                    Err(err) => {
                        failures.push(format!("pvc: {err}"));
                        false
                    }
                }
            } else {
                false
            };
            if !failures.is_empty() {
                return Err(PersistentWorkspaceBackendError::new(
                    format!(
                        "kubernetes persistent workspace cleanup errors: {}",
                        failures.join("; ")
                    ),
                    true,
                ));
            }
            Ok(erased)
        })
    }

    fn workload_env_diverges(
        &self,
        record: &PersistentWorkspaceRecordV1,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        self.run_async(self.workload_env_diverges_async(record))
    }

    fn scan_and_reconcile_orphans(
        &self,
        known_active_workspace_ids: &std::collections::HashSet<Uuid>,
    ) -> Result<K8sOrphanResourcesReport, PersistentWorkspaceBackendError> {
        let empty_retained = std::collections::HashSet::new();
        self.scan_and_reconcile_orphans_with_context(
            known_active_workspace_ids,
            &empty_retained,
            &|| known_active_workspace_ids.clone(),
        )
    }

    fn scan_and_reconcile_orphans_with_context(
        &self,
        known_active_workspace_ids: &std::collections::HashSet<Uuid>,
        retained_volume_workspace_ids: &std::collections::HashSet<Uuid>,
        recheck_active: &(dyn Fn() -> std::collections::HashSet<Uuid> + Sync),
    ) -> Result<K8sOrphanResourcesReport, PersistentWorkspaceBackendError> {
        let selector = format!(
            "labelSelector={}%3D{WORKSPACE_COMPONENT_VAL}",
            WORKSPACE_COMPONENT_KEY.replace('/', "%2F")
        );
        let legacy_selector = format!(
            "labelSelector={}%3D{WORKSPACE_MANAGED_BY_VAL}",
            WORKSPACE_MANAGED_BY_KEY.replace('/', "%2F")
        );
        let pods_url = format!("/api/v1/namespaces/{}/pods?{selector}", self.namespace);
        let pvcs_url = format!(
            "/api/v1/namespaces/{}/persistentvolumeclaims?{selector}",
            self.namespace
        );
        let netpols_urls = [
            format!(
                "/apis/networking.k8s.io/v1/namespaces/{}/networkpolicies?{selector}",
                self.namespace
            ),
            format!(
                "/apis/networking.k8s.io/v1/namespaces/{}/networkpolicies?{legacy_selector}",
                self.namespace
            ),
        ];
        let namespace = self.namespace.clone();
        self.run_async(async move {
            let mut report = K8sOrphanResourcesReport::default();
            let mut live_pod_ws_ids: std::collections::HashSet<Uuid> =
                std::collections::HashSet::new();
            // M299-B5 / OPUS-112: Never call `GET /secrets` (`list secrets`), which is
            // intentionally forbidden (403) by least-privilege gateway RBAC. Derive exact
            // `{base}-hmac` Secret names from observed orphan Pods, PVCs, and NetworkPolicies
            // (including legacy `app.kubernetes.io/managed-by=ai-guard` NetworkPolicies) and
            // inspect/delete each individually using permitted `get`/`delete` verbs.
            let mut candidate_secrets: BTreeMap<String, Option<Uuid>> = BTreeMap::new();

            let extract_ws_id = |item: &Value| -> Option<Uuid> {
                item["metadata"]["labels"]["ai-guard.ovpt.io/workspace-id"]
                    .as_str()
                    .and_then(|raw| Uuid::parse_str(raw).ok())
            };
            let is_safe_workspace_hmac_secret_name = |name: &str| -> bool {
                name.starts_with("aig-pw-")
                    && name.ends_with("-hmac")
                    && name.len() <= 253
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            };
            let record_candidate_secret =
                |candidates: &mut BTreeMap<String, Option<Uuid>>,
                 name: String,
                 ws_id: Option<Uuid>| {
                    if is_safe_workspace_hmac_secret_name(&name) {
                        candidates
                            .entry(name)
                            .and_modify(|existing| {
                                if existing.is_none() {
                                    *existing = ws_id;
                                }
                            })
                            .or_insert(ws_id);
                    }
                };

            if let Ok((200, body)) = self
                .transport
                .get_json(&pods_url, MissionRequestPurpose::Observation)
                .await
                && let Some(items) = body["items"].as_array()
            {
                for item in items {
                    let Some(name) = item["metadata"]["name"].as_str() else {
                        continue;
                    };
                    if !name.starts_with("aig-pw-") {
                        continue;
                    }
                    let ws_id = extract_ws_id(item);
                    if let Some(id) = ws_id {
                        live_pod_ws_ids.insert(id);
                    }
                    if ws_id.is_none_or(|id| !known_active_workspace_ids.contains(&id)) {
                        report.orphan_pods.push(name.to_owned());
                        record_candidate_secret(
                            &mut candidate_secrets,
                            format!("{name}-hmac"),
                            ws_id,
                        );
                        if let Some(id) = ws_id {
                            record_candidate_secret(
                                &mut candidate_secrets,
                                format!("{}-hmac", workspace_workload_name(id)),
                                Some(id),
                            );
                        }
                    }
                }
            }

            if let Ok((200, body)) = self
                .transport
                .get_json(&pvcs_url, MissionRequestPurpose::Observation)
                .await
                && let Some(items) = body["items"].as_array()
            {
                for item in items {
                    let Some(name) = item["metadata"]["name"].as_str() else {
                        continue;
                    };
                    if !name.starts_with("aig-pw-") {
                        continue;
                    }
                    let ws_id = extract_ws_id(item);
                    if ws_id.is_none_or(|id| {
                        !known_active_workspace_ids.contains(&id)
                            && !retained_volume_workspace_ids.contains(&id)
                    }) {
                        report.orphan_pvcs.push(name.to_owned());
                        if let Some(id) = ws_id {
                            record_candidate_secret(
                                &mut candidate_secrets,
                                format!("{}-hmac", workspace_workload_name(id)),
                                Some(id),
                            );
                        }
                    }
                }
            }

            let mut seen_netpols = std::collections::HashSet::new();
            for netpols_url in &netpols_urls {
                if let Ok((200, body)) = self
                    .transport
                    .get_json(netpols_url, MissionRequestPurpose::Observation)
                    .await
                    && let Some(items) = body["items"].as_array()
                {
                    for item in items {
                        let Some(name) = item["metadata"]["name"].as_str() else {
                            continue;
                        };
                        if !(name.starts_with("aig-pw-") && name.ends_with("-netpol"))
                            || !seen_netpols.insert(name.to_owned())
                        {
                            continue;
                        }
                        let ws_id = extract_ws_id(item);
                        if ws_id.is_none_or(|id| !known_active_workspace_ids.contains(&id)) {
                            let fresh_active = recheck_active();
                            if ws_id.is_some_and(|id| fresh_active.contains(&id)) {
                                continue;
                            }
                            report.orphan_network_policies.push(name.to_owned());
                            if let Some(base) = name.strip_suffix("-netpol") {
                                record_candidate_secret(
                                    &mut candidate_secrets,
                                    format!("{base}-hmac"),
                                    ws_id,
                                );
                            }
                            if let Some(id) = ws_id {
                                record_candidate_secret(
                                    &mut candidate_secrets,
                                    format!("{}-hmac", workspace_workload_name(id)),
                                    Some(id),
                                );
                            }
                            let has_live_pod =
                                ws_id.is_some_and(|id| live_pod_ws_ids.contains(&id));
                            if !has_live_pod {
                                let path = format!(
                                    "/apis/networking.k8s.io/v1/namespaces/{namespace}/networkpolicies/{name}"
                                );
                                if self
                                    .delete_ignore_not_found(&path, "networkpolicy", None)
                                    .await
                                    .is_ok()
                                {
                                    report.cleaned_network_policies.push(name.to_owned());
                                }
                            }
                        }
                    }
                }
            }

            for (secret_name, inferred_ws_id) in candidate_secrets {
                let path = format!("/api/v1/namespaces/{namespace}/secrets/{secret_name}");
                if let Ok((200, secret_doc)) = self
                    .transport
                    .get_json(&path, MissionRequestPurpose::Observation)
                    .await
                {
                    let ws_id = extract_ws_id(&secret_doc).or(inferred_ws_id);
                    if ws_id.is_none_or(|id| !known_active_workspace_ids.contains(&id)) {
                        let fresh_active = recheck_active();
                        if ws_id.is_some_and(|id| fresh_active.contains(&id)) {
                            continue;
                        }
                        report.orphan_secrets.push(secret_name.clone());
                        let has_live_pod = ws_id.is_some_and(|id| live_pod_ws_ids.contains(&id));
                        if !has_live_pod
                            && self
                                .delete_ignore_not_found(&path, "secret", None)
                                .await
                                .is_ok()
                        {
                            report.cleaned_secrets.push(secret_name);
                        }
                    }
                }
            }

            Ok(report)
        })
    }
}

#[cfg(test)]
mod proxy_key_rotation_tests {
    use super::*;

    #[test]
    fn write_proxy_key_file_replaces_readonly_key_across_pause_and_restart() {
        let dir = tempfile::Builder::new()
            .prefix("aig-pw-key-")
            .tempdir_in(std::env::temp_dir())
            .expect("tempdir");
        let backend = DockerPersistentWorkspaceBackend::new(
            PathBuf::from("podman"),
            "internal-net".into(),
            "runsc".into(),
            dir.path().to_path_buf(),
            None,
        );
        let ws_id = Uuid::new_v4();
        let key1 = [0x11u8; 32];
        let key2 = [0x22u8; 32];

        let p1 = backend
            .write_proxy_key_file(ws_id, &key1)
            .expect("generation 1 key write");
        assert_eq!(
            std::fs::read_to_string(&p1).expect("read gen 1 key"),
            hex::encode(key1)
        );
        // Generation 2 after pause MUST succeed even though p1 is 0o400 read-only.
        let p2 = backend
            .write_proxy_key_file(ws_id, &key2)
            .expect("generation 2 key rotation across 0o400 file");
        assert_eq!(p1, p2);
        assert_eq!(
            std::fs::read_to_string(&p2).expect("read gen 2 key"),
            hex::encode(key2)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&p2)
                .expect("stat key")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o400);
        }
    }

    #[cfg(unix)]
    #[test]
    fn kill_workspace_sends_sigkill_before_rm_f() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::Builder::new()
            .prefix("aig-pw-kill-")
            .tempdir_in(std::env::temp_dir())
            .expect("tempdir");
        let log_path = dir.path().join("invocations.log");
        let fake_cli = dir.path().join("fake-engine.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nexit 0\n",
            log_path.display()
        );
        std::fs::write(&fake_cli, script).expect("write fake engine");
        std::fs::set_permissions(&fake_cli, std::fs::Permissions::from_mode(0o700))
            .expect("chmod fake engine");

        let backend = DockerPersistentWorkspaceBackend::new(
            fake_cli,
            "internal-net".into(),
            "runsc".into(),
            dir.path().to_path_buf(),
            None,
        );
        let ws_id = Uuid::new_v4();
        let record = PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: ws_id,
            installation_id: Uuid::new_v4(),
            tenant_id: Uuid::new_v4(),
            data_workspace_id: None,
            data_workspace_slug: None,
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "Immediate kill test".into(),
            state: PersistentWorkspaceStateV1::Running,
            generation: 2,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Docker,
            image_digest: format!("sha256:{}", "a".repeat(64)),
            image_ref: "example.invalid/unleash@sha256:aaaa".into(),
            volume_name: "aig-pw-vol-kill".into(),
            workload_name: "aig-pw-wl-kill".into(),
            internal_ui_endpoint: Some("http://10.89.0.2:3000".into()),
            ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 1000,
                memory_mib: 1024,
                storage_gib: 10,
                storage_mib: None,
                pids_limit: 256,
            },
            idle_sleep_secs: 1800,
            ttl_secs: 86400,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://relay.invalid:8447".into(),
                model_profile_id: "claude-sonnet-managed".into(),
                mtls_secret_name: Some("unleash-worker-mtls".into()),
                guardport_url: "https://guardport.invalid:8443".into(),
                return_url: Some("https://hector.invalid/workspaces".into()),
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        };

        let removed = backend
            .kill_workspace(&record, true)
            .expect("kill_workspace succeeds");
        assert!(removed);
        let calls: Vec<String> = std::fs::read_to_string(&log_path)
            .expect("read log")
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(
            calls,
            vec![
                "kill --signal KILL aig-pw-wl-kill",
                "rm -f aig-pw-wl-kill",
                "volume rm -f aig-pw-vol-kill",
            ]
        );
    }

    /// OPUS-033 C5 (R7): the worker container/Pod receives its workspace-specific
    /// `UNLEASH_WEB_PUBLIC_ORIGIN` so `unleash-web` rejects foreign HTTPS origins.
    #[test]
    fn opus_033_worker_env_carries_the_workspace_public_origin() {
        let ws_id = Uuid::new_v4();
        let record = PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: ws_id,
            installation_id: Uuid::new_v4(),
            tenant_id: Uuid::new_v4(),
            data_workspace_id: None,
            data_workspace_slug: None,
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "Public origin env test".into(),
            state: PersistentWorkspaceStateV1::Running,
            generation: 1,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
            image_digest: format!("sha256:{}", "a".repeat(64)),
            image_ref: "example.invalid/unleash@sha256:aaaa".into(),
            volume_name: "aig-pw-vol-orig".into(),
            workload_name: "aig-pw-wl-orig".into(),
            internal_ui_endpoint: Some("http://10.89.0.2:3000".into()),
            ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 1000,
                memory_mib: 1024,
                storage_gib: 10,
                storage_mib: None,
                pids_limit: 256,
            },
            idle_sleep_secs: 1800,
            ttl_secs: 86400,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://relay.invalid:8447".into(),
                model_profile_id: "claude-sonnet-managed".into(),
                mtls_secret_name: Some("unleash-worker-mtls".into()),
                guardport_url: "https://guardport.invalid:8443".into(),
                return_url: Some("https://hector.invalid/workspaces".into()),
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        };
        let env =
            build_zero_secret_worker_env(&record, Some("https://{workspace}.ws.example.test"))
                .expect("worker env with template origin");
        assert_eq!(
            env.get("UNLEASH_WEB_PUBLIC_ORIGIN").map(String::as_str),
            Some(format!("https://w-{}.ws.example.test", ws_id.simple()).as_str())
        );
        let without =
            build_zero_secret_worker_env(&record, None).expect("worker env without origin");
        assert!(!without.contains_key("UNLEASH_WEB_PUBLIC_ORIGIN"));
    }

    #[test]
    fn opus_032_workspace_network_policy_verifier_fails_closed_on_malformed_and_public_ip_block() {
        let pod = json!({
            "metadata": {
                "namespace": "ai-guard",
                "labels": {
                    "app.kubernetes.io/component": "persistent-workspace",
                    "ai-guard.ovpt.io/workspace-id": "ws-1"
                }
            }
        });
        // Public /24 ipBlock selecting the workspace Pod must be refused fail-closed.
        let public_ip = json!({
            "items": [{
                "metadata": { "name": "allow-public-24", "namespace": "ai-guard" },
                "spec": {
                    "podSelector": {},
                    "egress": [{ "to": [{ "ipBlock": { "cidr": "198.51.100.0/24" } }] }]
                }
            }]
        });
        assert!(verify_workspace_network_policies(&pod, &public_ip).is_err());

        // Malformed matchLabels value (non-string) must fail closed, never silently skip.
        let malformed_labels = json!({
            "items": [{
                "metadata": { "name": "malformed-labels", "namespace": "ai-guard" },
                "spec": {
                    "podSelector": { "matchLabels": { "role": 42 } },
                    "egress": [{}]
                }
            }]
        });
        assert!(verify_workspace_network_policies(&pod, &malformed_labels).is_err());

        // Malformed matchExpressions values (non-array) must fail closed.
        let malformed_expr = json!({
            "items": [{
                "metadata": { "name": "malformed-expr", "namespace": "ai-guard" },
                "spec": {
                    "podSelector": {
                        "matchExpressions": [{ "key": "role", "operator": "In", "values": "bad" }]
                    },
                    "egress": [{}]
                }
            }]
        });
        assert!(verify_workspace_network_policies(&pod, &malformed_expr).is_err());

        // Foreign namespace wildcard policy does not affect this Pod's namespace.
        let foreign_ns = json!({
            "items": [{
                "metadata": { "name": "other-ns-open", "namespace": "other-ns" },
                "spec": {
                    "podSelector": {},
                    "egress": [{}]
                }
            }]
        });
        assert!(verify_workspace_network_policies(&pod, &foreign_ns).is_ok());
    }

    #[test]
    fn airgap_workspace_network_policy_scopes_peer_namespaces_without_stack1_leak() {
        let rec = PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: Uuid::nil(),
            installation_id: Uuid::nil(),
            tenant_id: Uuid::nil(),
            data_workspace_id: None,
            data_workspace_slug: None,
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "Airgap workspace test".into(),
            state: PersistentWorkspaceStateV1::Stopped,
            generation: 1,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
            image_digest: format!("sha256:{}", "b".repeat(64)),
            image_ref: "docker.io/dolicorp/unleash@sha256:bbbb".into(),
            volume_name: "ws-airgap-vol".into(),
            workload_name: "ws-airgap-test".into(),
            internal_ui_endpoint: None,
            ui_base_path: format!("/ui-proxy/workspaces/{}", Uuid::nil()),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 256,
                memory_mib: 512,
                storage_gib: 1,
                storage_mib: None,
                pids_limit: 128,
            },
            idle_sleep_secs: 600,
            ttl_secs: 3600,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://engine-v1.ovpt-aifm-airgap.svc.cluster.local:8447".into(),
                model_profile_id: "local-nemotron".into(),
                mtls_secret_name: Some("unleash-worker-mtls".into()),
                guardport_url: "https://gateway-mtls.ai-guard-airgap.svc.cluster.local:8443".into(),
                return_url: None,
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        };
        let np = build_kubernetes_workspace_network_policy_for_peers(
            "ai-guard-airgap",
            &rec,
            "ai-guard-airgap",
            "ovpt-aifm-airgap",
        );
        assert_eq!(np["metadata"]["namespace"], "ai-guard-airgap");
        assert_eq!(
            np["spec"]["ingress"][0]["from"][0]["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"],
            "ai-guard-airgap"
        );
        assert_eq!(
            np["spec"]["egress"][0]["to"][0]["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"],
            "ai-guard-airgap"
        );
        assert_eq!(
            np["spec"]["egress"][1]["to"][0]["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"],
            "ovpt-aifm-airgap"
        );
        let serialized = np.to_string();
        assert!(!serialized.contains("\"kubernetes.io/metadata.name\":\"ovpt-aifm\""));
        assert!(!serialized.contains("\"kubernetes.io/metadata.name\":\"ai-guard\""));
        // CLD-011: Airgap per-workspace NetworkPolicy omits L4 port 53 so CCNP
        // `ovtp-airgap-dns-l7` governs internal DNS without wildcard bypass.
        assert_eq!(np["spec"]["egress"].as_array().unwrap().len(), 2);
        assert!(!serialized.contains("kube-dns"));
        assert!(!serialized.contains("\"port\":53"));

        // Stack 1 Cloud preserves CoreDNS L4 egress unchanged (OPUS-107).
        let cloud_np = build_kubernetes_workspace_network_policy("ai-guard", &rec);
        assert_eq!(cloud_np["spec"]["egress"].as_array().unwrap().len(), 3);
        assert!(cloud_np.to_string().contains("kube-dns"));
    }

    fn assert_no_forbidden_egress_tokens_recursive(value: &Value, path: &str, forbid_dns: bool) {
        match value {
            Value::Object(map) => {
                for (k, v) in map {
                    assert!(
                        !matches!(k.as_str(), "ipBlock" | "cidr" | "toEntities" | "toFQDNs"),
                        "CLD-011 violation: forbidden key `{k}` at {path}"
                    );
                    assert_no_forbidden_egress_tokens_recursive(
                        v,
                        &format!("{path}.{k}"),
                        forbid_dns,
                    );
                }
            }
            Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    assert_no_forbidden_egress_tokens_recursive(
                        item,
                        &format!("{path}[{idx}]"),
                        forbid_dns,
                    );
                }
            }
            Value::String(s) => {
                for forbidden in ["0.0.0.0/0", "::/0"] {
                    assert!(
                        !s.contains(forbidden),
                        "CLD-011 violation: forbidden wildcard CIDR `{forbidden}` at {path} (`{s}`)"
                    );
                }
                assert_ne!(
                    s.as_str(),
                    "world",
                    "CLD-011 violation: forbidden entity `world` at {path}"
                );
                if forbid_dns {
                    for forbidden_dns in ["kube-dns", "kube-system"] {
                        assert!(
                            !s.contains(forbidden_dns),
                            "CLD-011 violation: Airgap NetworkPolicy must not reference `{forbidden_dns}` at {path} (`{s}`)"
                        );
                    }
                }
            }
            _ => {}
        }
    }

    fn assert_airgap_workspace_network_policy_contract(
        np: &Value,
        rec: &PersistentWorkspaceRecordV1,
        namespace: &str,
        gateway_namespace: &str,
        aifm_namespace: &str,
        expect_zero_stack1_refs: bool,
    ) {
        assert_eq!(np["apiVersion"], "networking.k8s.io/v1");
        assert_eq!(np["kind"], "NetworkPolicy");
        assert_eq!(
            np["metadata"]["name"],
            format!("{}-netpol", rec.workload_name)
        );
        assert_eq!(np["metadata"]["namespace"], namespace);
        assert_eq!(
            np["metadata"]["labels"]["app.kubernetes.io/managed-by"],
            "ai-guard"
        );
        assert_eq!(
            np["metadata"]["labels"]["ai-guard.ovpt.io/workspace-id"],
            rec.workspace_id.to_string()
        );
        if let Some(dws_id) = rec.data_workspace_id {
            assert_eq!(
                np["metadata"]["labels"]["ovpt.io/data-workspace-id"],
                dws_id.to_string()
            );
        }

        // Exact `spec` keys (only podSelector, policyTypes, ingress, egress) and podSelector (never `{}` wildcard).
        assert_eq!(
            np["spec"]
                .as_object()
                .expect("spec must be an object")
                .len(),
            4,
            "CLD-011: NetworkPolicy spec must only declare podSelector, policyTypes, ingress, egress"
        );
        assert_eq!(
            np["spec"]["podSelector"],
            json!({
                "matchLabels": {
                    "ai-guard.ovpt.io/workspace-id": rec.workspace_id.to_string()
                }
            })
        );
        assert_eq!(np["spec"]["policyTypes"], json!(["Ingress", "Egress"]));

        // Exact Ingress rule: ONLY gateway pod in `gateway_namespace` on `internal_ui_port`.
        assert_eq!(
            np["spec"]["ingress"],
            json!([
                {
                    "from": [
                        {
                            "namespaceSelector": {
                                "matchLabels": {
                                    "kubernetes.io/metadata.name": gateway_namespace
                                }
                            },
                            "podSelector": {
                                "matchLabels": {
                                    "app": "gateway"
                                }
                            }
                        }
                    ],
                    "ports": [
                        { "protocol": "TCP", "port": rec.c14_relay_config.internal_ui_port }
                    ]
                }
            ])
        );

        // Explicit CLD-011 L4 DNS & wildcard egress checks BEFORE exact array equality so
        // mutations report the exact forbidden port 53 / kube-dns / CIDR violation.
        let egress = np["spec"]["egress"]
            .as_array()
            .expect("spec.egress must be an array");
        for (rule_idx, rule) in egress.iter().enumerate() {
            let peers = rule["to"]
                .as_array()
                .expect("every egress rule must declare an explicit non-empty `to` array");
            assert!(
                !peers.is_empty(),
                "CLD-011 violation: egress rule {rule_idx} has empty `to` peer list"
            );
            for (peer_idx, peer) in peers.iter().enumerate() {
                assert!(
                    peer.get("ipBlock").is_none(),
                    "CLD-011 violation: egress rule {rule_idx} peer {peer_idx} must not declare ipBlock"
                );
                let ns_labels = peer["namespaceSelector"]["matchLabels"]
                    .as_object()
                    .expect("egress peer must declare namespaceSelector.matchLabels");
                let pod_labels = peer["podSelector"]["matchLabels"]
                    .as_object()
                    .expect("egress peer must declare podSelector.matchLabels");
                assert!(
                    !ns_labels.is_empty() && !pod_labels.is_empty(),
                    "CLD-011 violation: egress rule {rule_idx} peer {peer_idx} has wildcard selector"
                );
                assert_ne!(
                    ns_labels
                        .get("kubernetes.io/metadata.name")
                        .and_then(Value::as_str),
                    Some("kube-system"),
                    "CLD-011 violation: Airgap NetworkPolicy egress rule {rule_idx} targets kube-system"
                );
                assert_ne!(
                    pod_labels.get("k8s-app").and_then(Value::as_str),
                    Some("kube-dns"),
                    "CLD-011 violation: Airgap NetworkPolicy egress rule {rule_idx} targets kube-dns"
                );
            }

            let ports = rule["ports"]
                .as_array()
                .expect("every egress rule must declare an explicit non-empty `ports` array");
            assert!(
                !ports.is_empty(),
                "CLD-011 violation: egress rule {rule_idx} has empty `ports` list"
            );
            for (port_idx, port_entry) in ports.iter().enumerate() {
                let proto = port_entry["protocol"]
                    .as_str()
                    .expect("egress port must declare explicit protocol");
                assert_eq!(
                    proto, "TCP",
                    "CLD-011 violation: Airgap NetworkPolicy egress rule {rule_idx} port {port_idx} opens non-TCP protocol `{proto}` (port={})",
                    port_entry["port"]
                );
                let is_port_53 = port_entry["port"].as_u64() == Some(53)
                    || port_entry["port"].as_i64() == Some(53)
                    || port_entry["port"].as_str().is_some_and(|p| {
                        p == "53"
                            || p.eq_ignore_ascii_case("dns")
                            || p.eq_ignore_ascii_case("domain")
                    });
                assert!(
                    !is_port_53,
                    "CLD-011 violation: Airgap NetworkPolicy egress rule {rule_idx} opens L4 DNS port 53 (`{port_entry}`)"
                );
                assert!(
                    port_entry.get("endPort").is_none(),
                    "CLD-011 violation: Airgap NetworkPolicy egress rule {rule_idx} must not declare port ranges (`endPort`)"
                );
            }
        }

        // Exact 2-rule Egress contract (GuardPort TCP 8443 + AIFM engine-v1 TCP 8447 ONLY).
        assert_eq!(
            np["spec"]["egress"],
            json!([
                {
                    "to": [
                        {
                            "namespaceSelector": {
                                "matchLabels": {
                                    "kubernetes.io/metadata.name": gateway_namespace
                                }
                            },
                            "podSelector": {
                                "matchLabels": {
                                    "app": "gateway"
                                }
                            }
                        }
                    ],
                    "ports": [
                        { "protocol": "TCP", "port": 8443 }
                    ]
                },
                {
                    "to": [
                        {
                            "namespaceSelector": {
                                "matchLabels": {
                                    "kubernetes.io/metadata.name": aifm_namespace
                                }
                            },
                            "podSelector": {
                                "matchLabels": {
                                    "app.kubernetes.io/name": "engine-v1"
                                }
                            }
                        }
                    ],
                    "ports": [
                        { "protocol": "TCP", "port": 8447 }
                    ]
                }
            ]),
            "CLD-011: Airgap NetworkPolicy spec.egress must allow ONLY GuardPort:8443 and engine-v1:8447"
        );

        assert_no_forbidden_egress_tokens_recursive(np, "netpol", true);
        if expect_zero_stack1_refs {
            let serialized = np.to_string();
            assert!(!serialized.contains("\"kubernetes.io/metadata.name\":\"ai-guard\""));
            assert!(!serialized.contains("\"kubernetes.io/metadata.name\":\"ovpt-aifm\""));
        }
    }

    /// Mandat 151 (clôture M108 Phase 14 · `CLD-011`): locks the Rust `NetworkPolicy` generator
    /// (`build_kubernetes_workspace_network_policy` & `build_kubernetes_workspace_network_policy_for_peers`)
    /// against reverting L4 DNS port 53 omission in Airgap mode, weakening any `-airgap` trigger,
    /// drifting peer selectors, or introducing `0.0.0.0/0` / `::/0` / `ipBlock` wildcards.
    #[test]
    fn cld_011_airgap_network_policy_generator_omits_l4_dns_port_53_and_wildcards() {
        let ws_id = Uuid::new_v4();
        let dws_id = Uuid::new_v4();
        let rec = PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: ws_id,
            installation_id: Uuid::new_v4(),
            tenant_id: Uuid::new_v4(),
            data_workspace_id: Some(dws_id),
            data_workspace_slug: Some("rd-airgap".into()),
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "Airgap CLD-011 mutation lock".into(),
            state: PersistentWorkspaceStateV1::Stopped,
            generation: 1,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
            image_digest: format!("sha256:{}", "d".repeat(64)),
            image_ref: "registry.k8s.home.arpa/dev/unleash@sha256:dddd".into(),
            volume_name: "aig-pw-vol-cld011".into(),
            workload_name: "aig-pw-ws-cld011".into(),
            internal_ui_endpoint: None,
            ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 500,
                memory_mib: 512,
                storage_gib: 2,
                storage_mib: None,
                pids_limit: 128,
            },
            idle_sleep_secs: 600,
            ttl_secs: 3600,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://engine-v1.ovpt-aifm-airgap.svc.cluster.local:8447".into(),
                model_profile_id: "local-nemotron".into(),
                mtls_secret_name: Some("unleash-worker-mtls".into()),
                guardport_url: "https://gateway-mtls.ai-guard-airgap.svc.cluster.local:8443".into(),
                return_url: None,
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        };

        // 1. Full Stack 2 Airgap (all three namespaces in `-airgap`): zero port 53, zero Stack 1 leak.
        let full_airgap = build_kubernetes_workspace_network_policy_for_peers(
            "ai-guard-airgap",
            &rec,
            "ai-guard-airgap",
            "ovpt-aifm-airgap",
        );
        assert_airgap_workspace_network_policy_contract(
            &full_airgap,
            &rec,
            "ai-guard-airgap",
            "ai-guard-airgap",
            "ovpt-aifm-airgap",
            true,
        );
        // Must also pass the fail-closed OPUS-032 NetworkPolicy verifier for its own Pod.
        let airgap_pod = build_kubernetes_workspace_pod(
            "ai-guard-airgap",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            Some("unleash-worker-mtls"),
            "aig-pw-ws-cld011-hmac",
            Some("https://ws-ai-guard-airgap.dev.k8s.home.arpa"),
        )
        .expect("airgap workspace pod");
        verify_workspace_network_policies(&airgap_pod, &json!({ "items": [full_airgap] }))
            .expect("generated Airgap NetworkPolicy must satisfy fail-closed OPUS-032 verifier");

        // 2. Each individual `*-airgap` namespace trigger (including a generic suffix) MUST
        // independently suppress L4 DNS 53.
        for (ns, gw_ns, aifm_ns) in [
            ("ai-guard-airgap", "ai-guard", "ovpt-aifm"),
            ("tenant-x-airgap", "ai-guard", "ovpt-aifm"),
            ("ws-confined", "ai-guard-airgap", "ovpt-aifm"),
            ("ws-confined", "ai-guard", "ovpt-aifm-airgap"),
        ] {
            let np = build_kubernetes_workspace_network_policy_for_peers(ns, &rec, gw_ns, aifm_ns);
            assert_airgap_workspace_network_policy_contract(&np, &rec, ns, gw_ns, aifm_ns, false);
        }

        // Wrapper `build_kubernetes_workspace_network_policy` delegates cleanly for `*-airgap`.
        let wrapper_airgap = build_kubernetes_workspace_network_policy("ai-guard-airgap", &rec);
        assert_airgap_workspace_network_policy_contract(
            &wrapper_airgap,
            &rec,
            "ai-guard-airgap",
            "ai-guard",
            "ovpt-aifm",
            false,
        );

        // 3. Stack 1 Cloud control preserves strict CoreDNS L4 egress (OPUS-107) with zero ipBlock/CIDR.
        let cloud_np = build_kubernetes_workspace_network_policy("ai-guard", &rec);
        assert_no_forbidden_egress_tokens_recursive(&cloud_np, "cloud_netpol", false);
        assert_eq!(
            cloud_np["spec"]["egress"],
            json!([
                {
                    "to": [{
                        "namespaceSelector": { "matchLabels": { "kubernetes.io/metadata.name": "ai-guard" } },
                        "podSelector": { "matchLabels": { "app": "gateway" } }
                    }],
                    "ports": [{ "protocol": "TCP", "port": 8443 }]
                },
                {
                    "to": [{
                        "namespaceSelector": { "matchLabels": { "kubernetes.io/metadata.name": "ovpt-aifm" } },
                        "podSelector": { "matchLabels": { "app.kubernetes.io/name": "engine-v1" } }
                    }],
                    "ports": [{ "protocol": "TCP", "port": 8447 }]
                },
                {
                    "to": [{
                        "namespaceSelector": { "matchLabels": { "kubernetes.io/metadata.name": "kube-system" } },
                        "podSelector": { "matchLabels": { "k8s-app": "kube-dns" } }
                    }],
                    "ports": [
                        { "protocol": "UDP", "port": 53 },
                        { "protocol": "TCP", "port": 53 }
                    ]
                }
            ]),
            "Stack 1 Cloud workspace NetworkPolicy must preserve exact OPUS-107 CoreDNS egress"
        );
    }

    #[test]
    fn crb_001_kubernetes_workspace_pod_uses_burstable_requests_and_tcp_readiness_probe() {
        let mut rec = PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: Uuid::new_v4(),
            installation_id: Uuid::new_v4(),
            tenant_id: Uuid::new_v4(),
            data_workspace_id: None,
            data_workspace_slug: None,
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "CRB-001 Burstable QoS test".into(),
            state: PersistentWorkspaceStateV1::Stopped,
            generation: 1,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
            image_digest: format!("sha256:{}", "c".repeat(64)),
            image_ref: "docker.io/dolicorp/unleash@sha256:cccc".into(),
            volume_name: "aig-pw-vol-crb001".into(),
            workload_name: "aig-pw-ws-crb001".into(),
            internal_ui_endpoint: None,
            ui_base_path: format!("/ui-proxy/workspaces/{}", Uuid::new_v4()),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 2000,
                memory_mib: 2048,
                storage_gib: 10,
                storage_mib: None,
                pids_limit: 256,
            },
            idle_sleep_secs: 1800,
            ttl_secs: 86400,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447".into(),
                model_profile_id: "sovereign-default".into(),
                mtls_secret_name: Some("unleash-worker-mtls".into()),
                guardport_url: "https://gateway-mtls.ai-guard.svc.cluster.local:8443".into(),
                return_url: Some("https://aifm.dev.k8s.home.arpa".into()),
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        };
        let pod = build_kubernetes_workspace_pod(
            "ai-guard",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            Some("unleash-worker-mtls"),
            "aig-pw-ws-crb001-hmac",
            Some("https://ws-ai-guard.dev.k8s.home.arpa"),
        )
        .expect("k8s workspace pod");
        assert_eq!(pod["spec"]["enableServiceLinks"], false);
        let container = &pod["spec"]["containers"][0];
        assert_eq!(container["resources"]["requests"]["cpu"], "100m");
        assert_eq!(container["resources"]["requests"]["memory"], "256Mi");
        assert_eq!(container["resources"]["limits"]["cpu"], "2000m");
        assert_eq!(container["resources"]["limits"]["memory"], "2048Mi");
        assert_eq!(
            container["resources"]["limits"]["ephemeral-storage"],
            "512Mi"
        );
        assert_eq!(container["readinessProbe"]["tcpSocket"]["port"], 3000);

        // Smaller ceilings must never produce requests greater than limits.
        rec.resources.cpu_millicores = 64;
        rec.resources.memory_mib = 128;
        let small_pod = build_kubernetes_workspace_pod(
            "ai-guard",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            Some("unleash-worker-mtls"),
            "aig-pw-ws-crb001-hmac",
            Some("https://ws-ai-guard.dev.k8s.home.arpa"),
        )
        .expect("small k8s workspace pod");
        let small_c = &small_pod["spec"]["containers"][0];
        assert_eq!(small_c["resources"]["requests"]["cpu"], "64m");
        assert_eq!(small_c["resources"]["requests"]["memory"], "128Mi");
        assert_eq!(small_c["resources"]["limits"]["cpu"], "64m");
        assert_eq!(small_c["resources"]["limits"]["memory"], "128Mi");

        // Custom non-root UID/GID (e.g. TrueNAS NFSv4.1 mapall under gVisor directfs) is applied
        // consistently to runAsUser, runAsGroup, and fsGroup while UID/GID 0 is refused fail-closed.
        let nfs_pod = build_kubernetes_workspace_pod_with_ids(
            "ai-guard",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            Some("unleash-worker-mtls"),
            "aig-pw-ws-crb001-hmac",
            Some("https://ws-ai-guard.dev.k8s.home.arpa"),
            3101,
            3001,
        )
        .expect("custom non-root uid/gid workspace pod");
        assert_eq!(nfs_pod["spec"]["securityContext"]["runAsNonRoot"], true);
        assert_eq!(nfs_pod["spec"]["securityContext"]["runAsUser"], 3101);
        assert_eq!(nfs_pod["spec"]["securityContext"]["runAsGroup"], 3001);
        assert_eq!(nfs_pod["spec"]["securityContext"]["fsGroup"], 3001);

        let root_err = build_kubernetes_workspace_pod_with_ids(
            "ai-guard",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            None,
            "aig-pw-ws-crb001-hmac",
            None,
            0,
            3001,
        )
        .expect_err("UID 0 must be refused fail-closed");
        assert!(root_err.contains("non-root"));
    }

    #[test]
    fn m286_checkpoint_path_confinement_rejects_traversal_and_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("checkpoints");
        std::fs::create_dir_all(&root).expect("create root");

        let ws = Uuid::new_v4();
        let ckpt = Uuid::new_v4();
        let valid = workspace_checkpoint_archive(ws, 1_766_400_000, ckpt);
        let confined = confine_checkpoint_path(&root, &valid).expect("valid archive name confined");
        assert!(confined.starts_with(std::fs::canonicalize(&root).unwrap()));
        assert_eq!(
            confined.file_name().and_then(|n| n.to_str()),
            Some(valid.as_str())
        );

        for evil in [
            "../escape.tar.gz",
            "sub/ws-11111111-1111-4111-8111-111111111111-1-22222222-2222-4222-8222-222222222222.tar.gz",
            "ws-11111111-1111-4111-8111-111111111111-1-22222222-2222-4222-8222-222222222222.tar.gz/..",
            "ws-not-a-uuid-1-also-bad.tar.gz",
            "arbitrary.tar.gz",
            "",
        ] {
            assert!(
                confine_checkpoint_path(&root, evil).is_err(),
                "must refuse invalid or traversal archive name: {evil}"
            );
        }

        #[cfg(unix)]
        {
            let link = dir.path().join("checkpoints-link");
            std::os::unix::fs::symlink(&root, &link).expect("create symlink");
            assert!(
                confine_checkpoint_path(&link, &valid).is_err(),
                "symlink checkpoint root must be refused fail-closed"
            );
            assert!(
                confine_checkpoint_output_path(&link, "docker.archive").is_err(),
                "symlink output root must be refused fail-closed"
            );
        }

        // Backend output path confinement accepts clean single-segment filenames (e.g. astra_179_checkpoint)
        // while still blocking traversal, hidden dotfiles, and path separators.
        let out_ok = confine_checkpoint_output_path(&root, "docker.archive")
            .expect("safe single-segment backend output filename confined");
        assert!(out_ok.starts_with(std::fs::canonicalize(&root).unwrap()));
        for bad_out in ["../escape.archive", "sub/docker.archive", ".hidden", ""] {
            assert!(
                confine_checkpoint_output_path(&root, bad_out).is_err(),
                "must refuse unsafe output filename: {bad_out}"
            );
        }
    }
}

#[cfg(all(test, unix))]
mod p1_01_orphan_reconciler_tests {
    use super::*;
    use crate::runtime::kubernetes::{KubernetesAuthorityV1, KubernetesCredentials};
    use sha2::Sha256;
    use std::collections::{HashMap, HashSet};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;
    use tokio_rustls::rustls::{
        self,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    };

    const TEST_TOKEN: &str = "p1-01-k8s-bearer-token-0000000000000000000000001";
    const TEST_NS: &str = "ai-guard";

    fn sample_record(ws_id: Uuid, workload_name: &str) -> PersistentWorkspaceRecordV1 {
        PersistentWorkspaceRecordV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
            workspace_id: ws_id,
            installation_id: Uuid::new_v4(),
            tenant_id: Uuid::new_v4(),
            data_workspace_id: None,
            data_workspace_slug: None,
            owner_principal_id: "alice@asterive".into(),
            owner_display_name: "Alice Martin".into(),
            label: "P1-01 workspace".into(),
            state: PersistentWorkspaceStateV1::Stopped,
            generation: 1,
            runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
            image_digest: format!("sha256:{}", "a".repeat(64)),
            image_ref: "registry.k8s.home.arpa/dev/unleash@sha256:aaaa".into(),
            volume_name: format!("aig-pw-vol-{}", &ws_id.simple().to_string()[..12]),
            workload_name: workload_name.into(),
            internal_ui_endpoint: None,
            ui_base_path: format!("/ui-proxy/workspaces/{ws_id}"),
            resources: PersistentWorkspaceResourcesV1 {
                cpu_millicores: 500,
                memory_mib: 512,
                storage_gib: 2,
                storage_mib: None,
                pids_limit: 128,
            },
            idle_sleep_secs: 600,
            ttl_secs: 3600,
            c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
                relay_url: "https://engine-v1.ovpt-aifm.svc.cluster.local:8447".into(),
                model_profile_id: "local-nemotron".into(),
                mtls_secret_name: None,
                guardport_url: "https://gateway-mtls.ai-guard.svc.cluster.local:8443".into(),
                return_url: None,
                internal_ui_port: 3000,
                relay_token: None,
            },
            latest_checkpoint_sha256: None,
            latest_checkpoint_bytes: None,
            storage_bytes_used: 0,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_000,
            last_active_at: 1_700_000_000,
            expires_at: 1_700_086_400,
            killed_at: None,
            kill_reason: None,
        }
    }

    #[derive(Default)]
    struct MockApiState {
        calls: Vec<(String, String)>,
        netpols: Vec<Value>,
        secrets: HashMap<String, Value>,
        pods: HashMap<String, Value>,
        pvcs: HashMap<String, Value>,
        posted_secrets: Vec<Value>,
        posted_netpols: Vec<Value>,
        posted_pods: Vec<Value>,
        deleted_paths: Vec<String>,
        fail_pod_create: bool,
    }

    fn generate_loopback_tls(dir: &std::path::Path) -> (PathBuf, PathBuf, PathBuf, String) {
        let ca_key = dir.join("ca.key");
        let ca_crt = dir.join("ca.crt");
        let srv_key = dir.join("srv.key");
        let srv_csr = dir.join("srv.csr");
        let srv_crt = dir.join("srv.crt");
        let srv_ext = dir.join("srv.ext");
        std::fs::write(
            &srv_ext,
            "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
        )
        .unwrap();
        let run = |args: &[&str]| {
            let out = std::process::Command::new("openssl")
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "openssl failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            ca_key.to_str().unwrap(),
            "-out",
            ca_crt.to_str().unwrap(),
            "-days",
            "2",
            "-subj",
            "/CN=p1-01-k8s-test-ca",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
        ]);
        run(&[
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            srv_key.to_str().unwrap(),
            "-out",
            srv_csr.to_str().unwrap(),
            "-subj",
            "/CN=127.0.0.1",
        ]);
        run(&[
            "x509",
            "-req",
            "-in",
            srv_csr.to_str().unwrap(),
            "-CA",
            ca_crt.to_str().unwrap(),
            "-CAkey",
            ca_key.to_str().unwrap(),
            "-CAcreateserial",
            "-extfile",
            srv_ext.to_str().unwrap(),
            "-out",
            srv_crt.to_str().unwrap(),
            "-days",
            "2",
        ]);
        std::fs::set_permissions(&ca_crt, std::fs::Permissions::from_mode(0o600)).unwrap();
        let ca_bytes = std::fs::read(&ca_crt).unwrap();
        let ca_sha256 = hex::encode(Sha256::digest(&ca_bytes));
        (ca_crt, srv_crt, srv_key, ca_sha256)
    }

    fn matches_label_selector(item: &Value, query: &str) -> bool {
        let Some(sel) = query
            .split('&')
            .find_map(|kv| kv.strip_prefix("labelSelector="))
        else {
            return true;
        };
        let decoded = sel
            .replace("%2F", "/")
            .replace("%2f", "/")
            .replace("%3D", "=")
            .replace("%3d", "=");
        let Some((k, v)) = decoded.split_once('=') else {
            return false;
        };
        item["metadata"]["labels"][k].as_str() == Some(v)
    }

    fn spawn_mock_k8s(
        dir: &std::path::Path,
        state: Arc<Mutex<MockApiState>>,
    ) -> (
        KubernetesPersistentWorkspaceBackend,
        std::thread::JoinHandle<()>,
    ) {
        crate::tls::ensure_crypto_provider();
        let dir_canon = std::fs::canonicalize(dir).unwrap();
        let dir = dir_canon.as_path();
        let (ca_path, srv_crt, srv_key, ca_sha256) = generate_loopback_tls(dir);
        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(&srv_crt)
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let key = PrivateKeyDer::from_pem_file(&srv_key).unwrap();
        let cfg = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(cfg));
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std_listener.set_nonblocking(true).unwrap();
        let addr = std_listener.local_addr().unwrap();

        let srv_state = Arc::clone(&state);
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = TcpListener::from_std(std_listener).unwrap();
                while let Ok((tcp, _)) = listener.accept().await {
                    let acceptor = acceptor.clone();
                    let srv_state = Arc::clone(&srv_state);
                    tokio::spawn(async move {
                        let Ok(tls) = acceptor.accept(tcp).await else {
                            return;
                        };
                        let mut reader = BufReader::new(tls);
                        loop {
                            let mut request_line = String::new();
                            let Ok(n) = reader.read_line(&mut request_line).await else {
                                return;
                            };
                            if n == 0 {
                                return;
                            }
                            let mut parts = request_line.split_whitespace();
                            let method = parts.next().unwrap_or("").to_owned();
                            let target = parts.next().unwrap_or("").to_owned();
                            let mut content_length: usize = 0;
                            loop {
                                let mut hdr = String::new();
                                if reader.read_line(&mut hdr).await.unwrap_or(0) == 0
                                    || hdr == "\r\n"
                                    || hdr == "\n"
                                {
                                    break;
                                }
                                if let Some((k, v)) = hdr.split_once(':')
                                    && k.trim().eq_ignore_ascii_case("content-length")
                                {
                                    content_length = v.trim().parse().unwrap_or(0);
                                }
                            }
                            let mut body = vec![0u8; content_length];
                            if content_length > 0 && reader.read_exact(&mut body).await.is_err() {
                                return;
                            }
                            let (path, query) = target.split_once('?').unwrap_or((&target, ""));
                            let (status, resp_json): (u16, Value) = {
                                let mut st = srv_state.lock().unwrap();
                                st.calls.push((method.clone(), target.clone()));
                                if method == "GET" && path == "/apis/node.k8s.io/v1/runtimeclasses/gvisor" {
                                    (200, json!({ "metadata": { "name": "gvisor" }, "handler": "runsc" }))
                                } else if method == "GET" && path == "/apis/storage.k8s.io/v1/storageclasses/ws-sc" {
                                    (
                                        200,
                                        json!({
                                            "metadata": {
                                                "name": "ws-sc",
                                                "labels": { "ovtp.io/purpose": "ai-guard-workspaces" }
                                            },
                                            "provisioner": "truenas.csi/dedicated",
                                            "reclaimPolicy": "Delete"
                                        }),
                                    )
                                } else if method == "GET"
                                    && (path == format!("/api/v1/namespaces/{TEST_NS}/pods")
                                        || path
                                            == format!(
                                                "/api/v1/namespaces/{TEST_NS}/persistentvolumeclaims"
                                            ))
                                {
                                    (200, json!({ "items": [] }))
                                } else if method == "GET" && path == format!("/apis/networking.k8s.io/v1/namespaces/{TEST_NS}/networkpolicies") {
                                    let items: Vec<Value> = st
                                        .netpols
                                        .iter()
                                        .filter(|np| matches_label_selector(np, query))
                                        .cloned()
                                        .collect();
                                    (200, json!({ "items": items }))
                                } else if method == "GET" && path.starts_with(&format!("/api/v1/namespaces/{TEST_NS}/pods/")) {
                                    let name = path.rsplit('/').next().unwrap_or("");
                                    if let Some(doc) = st.pods.get(name) {
                                        (200, doc.clone())
                                    } else {
                                        (404, json!({ "status": "Failure" }))
                                    }
                                } else if method == "GET" && path.starts_with(&format!("/api/v1/namespaces/{TEST_NS}/persistentvolumeclaims/")) {
                                    let name = path.rsplit('/').next().unwrap_or("");
                                    if let Some(doc) = st.pvcs.get(name) {
                                        (200, doc.clone())
                                    } else {
                                        (404, json!({ "status": "Failure" }))
                                    }
                                } else if method == "GET" && path.starts_with(&format!("/api/v1/namespaces/{TEST_NS}/secrets/")) {
                                    let name = path.rsplit('/').next().unwrap_or("");
                                    if let Some(doc) = st.secrets.get(name) {
                                        (200, doc.clone())
                                    } else {
                                        (404, json!({ "status": "Failure" }))
                                    }
                                } else if method == "POST" && path == format!("/api/v1/namespaces/{TEST_NS}/secrets") {
                                    let doc: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                                    if let Some(name) = doc["metadata"]["name"].as_str() {
                                        st.secrets.insert(name.to_owned(), doc.clone());
                                    }
                                    st.posted_secrets.push(doc.clone());
                                    (201, doc)
                                } else if method == "POST" && path == format!("/api/v1/namespaces/{TEST_NS}/persistentvolumeclaims") {
                                    let doc: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                                    let name = doc["metadata"]["name"].as_str().unwrap_or("").to_owned();
                                    if !name.is_empty() && st.pvcs.contains_key(&name) {
                                        (409, json!({ "status": "Failure", "reason": "AlreadyExists" }))
                                    } else {
                                        if !name.is_empty() {
                                            st.pvcs.insert(name, doc.clone());
                                        }
                                        (201, doc)
                                    }
                                } else if method == "POST" && path == format!("/apis/networking.k8s.io/v1/namespaces/{TEST_NS}/networkpolicies") {
                                    let doc: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                                    st.posted_netpols.push(doc.clone());
                                    (201, doc)
                                } else if method == "POST" && path == format!("/api/v1/namespaces/{TEST_NS}/pods") {
                                    if st.fail_pod_create {
                                        (422, json!({ "status": "Failure", "message": "simulated admission failure" }))
                                    } else {
                                        let mut doc: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                                        st.posted_pods.push(doc.clone());
                                        doc["status"] = json!({
                                            "phase": "Running",
                                            "podIP": "10.42.9.88",
                                            "conditions": [{ "type": "Ready", "status": "True" }]
                                        });
                                        if let Some(name) = doc["metadata"]["name"].as_str() {
                                            st.pods.insert(name.to_owned(), doc.clone());
                                        }
                                        (201, doc)
                                    }
                                } else if method == "DELETE" {
                                    st.deleted_paths.push(path.to_owned());
                                    if let Some(name) = path.strip_prefix(&format!("/api/v1/namespaces/{TEST_NS}/pods/")) {
                                        st.pods.remove(name);
                                    }
                                    (200, json!({ "status": "Success" }))
                                } else {
                                    (404, json!({ "status": "Failure" }))
                                }
                            };
                            let resp_body = serde_json::to_vec(&resp_json).unwrap();
                            let resp = format!(
                                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                resp_body.len()
                            );
                            let inner = reader.get_mut();
                            if inner.write_all(resp.as_bytes()).await.is_err()
                                || inner.write_all(&resp_body).await.is_err()
                                || inner.flush().await.is_err()
                            {
                                return;
                            }
                        }
                    });
                }
            });
        });

        let token_path = dir.join("sa.token");
        std::fs::write(&token_path, TEST_TOKEN).unwrap();
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&ca_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let authority = KubernetesAuthorityV1::new(
            Uuid::new_v4(),
            &format!("https://127.0.0.1:{}", addr.port()),
            "11111111-1111-4111-8111-111111111111",
            TEST_NS,
            "22222222-2222-4222-8222-222222222222",
            &ca_sha256,
        )
        .unwrap();
        let creds = KubernetesCredentials::bearer(
            crate::control_fs::PrivateFile::open(&ca_path, 65_536).unwrap(),
            crate::control_fs::PrivateFile::open(&token_path, 65_536).unwrap(),
        );
        let backend = KubernetesPersistentWorkspaceBackend::connect(
            &authority,
            creds,
            TEST_NS.into(),
            "ws-sc".into(),
            "ai-guard-unleash-workspace-worker".into(),
            "gvisor".into(),
            None,
        )
        .unwrap();
        (backend, thread)
    }

    #[test]
    fn p1_01_netpol_manifest_carries_workspace_component_label() {
        let ws_id = Uuid::new_v4();
        let rec = sample_record(ws_id, "aig-pw-ws-labeled00001");
        let np = build_kubernetes_workspace_network_policy_for_peers(
            TEST_NS,
            &rec,
            "ai-guard",
            "ovpt-aifm",
        );
        assert_eq!(
            np["metadata"]["labels"]["ai-guard.ovpt.io/component"],
            json!("persistent-unleash-workspace"),
            "workspace NetworkPolicy MUST carry ai-guard.ovpt.io/component=persistent-unleash-workspace"
        );
        assert_eq!(
            np["metadata"]["labels"]["app.kubernetes.io/managed-by"],
            json!("ai-guard")
        );
    }

    #[test]
    fn p1_01_orphan_reconciler_cleans_legacy_and_labeled_netpols_and_derived_hmac_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ws = Uuid::new_v4();
        let labeled_ws = Uuid::new_v4();
        let active_ws = Uuid::new_v4();
        let legacy_base = workspace_workload_name(legacy_ws);
        let labeled_base = workspace_workload_name(labeled_ws);
        let active_base = workspace_workload_name(active_ws);

        let state = Arc::new(Mutex::new(MockApiState {
            netpols: vec![
                // Legacy NetPol created before P1-01: lacks component label, only managed-by=ai-guard
                json!({
                    "metadata": {
                        "name": format!("{legacy_base}-netpol"),
                        "labels": {
                            "app.kubernetes.io/managed-by": "ai-guard",
                            "ai-guard.ovpt.io/workspace-id": legacy_ws.to_string()
                        }
                    }
                }),
                // New NetPol with both labels
                json!({
                    "metadata": {
                        "name": format!("{labeled_base}-netpol"),
                        "labels": {
                            "app.kubernetes.io/managed-by": "ai-guard",
                            "ai-guard.ovpt.io/component": "persistent-unleash-workspace",
                            "ai-guard.ovpt.io/workspace-id": labeled_ws.to_string()
                        }
                    }
                }),
                // Active workspace NetPol: MUST NOT be deleted
                json!({
                    "metadata": {
                        "name": format!("{active_base}-netpol"),
                        "labels": {
                            "app.kubernetes.io/managed-by": "ai-guard",
                            "ai-guard.ovpt.io/component": "persistent-unleash-workspace",
                            "ai-guard.ovpt.io/workspace-id": active_ws.to_string()
                        }
                    }
                }),
                // Non-workspace managed NetPol: MUST NOT be touched
                json!({
                    "metadata": {
                        "name": "ai-guard-gateway-custom",
                        "labels": { "app.kubernetes.io/managed-by": "ai-guard" }
                    }
                }),
            ],
            secrets: HashMap::from([
                (
                    format!("{legacy_base}-hmac"),
                    json!({
                        "metadata": {
                            "name": format!("{legacy_base}-hmac"),
                            "labels": {
                                "app.kubernetes.io/managed-by": "ai-guard",
                                "ai-guard.ovpt.io/workspace-id": legacy_ws.to_string()
                            }
                        }
                    }),
                ),
                (
                    format!("{labeled_base}-hmac"),
                    json!({
                        "metadata": {
                            "name": format!("{labeled_base}-hmac"),
                            "labels": {
                                "app.kubernetes.io/managed-by": "ai-guard",
                                "ai-guard.ovpt.io/component": "persistent-unleash-workspace",
                                "ai-guard.ovpt.io/workspace-id": labeled_ws.to_string()
                            }
                        }
                    }),
                ),
            ]),
            ..Default::default()
        }));

        let (backend, _srv) = spawn_mock_k8s(dir.path(), Arc::clone(&state));
        let active_ids = HashSet::from([active_ws]);
        let report = backend
            .scan_and_reconcile_orphans(&active_ids)
            .expect("orphan reconciliation");

        assert!(
            report
                .cleaned_network_policies
                .contains(&format!("{legacy_base}-netpol")),
            "legacy orphan NetPol must be discovered and deleted: {report:?}"
        );
        assert!(
            report
                .cleaned_network_policies
                .contains(&format!("{labeled_base}-netpol")),
            "labeled orphan NetPol must be discovered and deleted: {report:?}"
        );
        assert!(
            !report
                .cleaned_network_policies
                .contains(&format!("{active_base}-netpol")),
            "active workspace NetPol must not be deleted"
        );
        assert!(
            report
                .cleaned_secrets
                .contains(&format!("{legacy_base}-hmac")),
            "derived legacy orphan HMAC secret must be deleted: {report:?}"
        );
        assert!(
            report
                .cleaned_secrets
                .contains(&format!("{labeled_base}-hmac")),
            "derived labeled orphan HMAC secret must be deleted: {report:?}"
        );
        let st = state.lock().unwrap();
        assert!(
            !st.calls.iter().any(|(m, p)| m == "GET"
                && p.starts_with(&format!("/api/v1/namespaces/{TEST_NS}/secrets?"))
                || (m == "GET" && p == &format!("/api/v1/namespaces/{TEST_NS}/secrets"))),
            "reconciler must NEVER call list secrets (M299-B5)"
        );
        assert!(
            !st.deleted_paths
                .iter()
                .any(|p| p.contains("ai-guard-gateway-custom")),
            "non-workspace NetworkPolicy must never be deleted"
        );
    }

    #[test]
    fn p1_01_start_workspace_rolls_back_netpol_and_hmac_secret_on_pod_create_failure() {
        let dir = tempfile::tempdir().unwrap();
        let ws_id = Uuid::new_v4();
        let workload_name = workspace_workload_name(ws_id);
        let rec = sample_record(ws_id, &workload_name);
        let state = Arc::new(Mutex::new(MockApiState {
            fail_pod_create: true,
            ..Default::default()
        }));
        let (backend, _srv) = spawn_mock_k8s(dir.path(), Arc::clone(&state));
        let err = backend
            .start_workspace(&rec, &[0x42u8; 32])
            .expect_err("pod creation failure must fail start_workspace");
        assert!(
            err.message.contains("422"),
            "unexpected error: {}",
            err.message
        );

        let st = state.lock().unwrap();
        assert_eq!(st.posted_secrets.len(), 1);
        assert_eq!(
            st.posted_secrets[0]["metadata"]["labels"]["ai-guard.ovpt.io/component"],
            json!("persistent-unleash-workspace"),
            "workspace HMAC secret MUST carry ai-guard.ovpt.io/component=persistent-unleash-workspace"
        );
        let expected_np_del = format!(
            "/apis/networking.k8s.io/v1/namespaces/{TEST_NS}/networkpolicies/{workload_name}-netpol"
        );
        let expected_sec_del = format!("/api/v1/namespaces/{TEST_NS}/secrets/{workload_name}-hmac");
        assert!(
            st.deleted_paths.contains(&expected_np_del),
            "start_workspace must roll back NetworkPolicy on pod failure; deleted={:?}",
            st.deleted_paths
        );
        assert!(
            st.deleted_paths.contains(&expected_sec_del),
            "start_workspace must roll back HMAC Secret on pod failure; deleted={:?}",
            st.deleted_paths
        );
        assert!(
            !st.deleted_paths
                .iter()
                .any(|p| p.contains("persistentvolumeclaims")),
            "rollback must preserve persistent PVC data; deleted={:?}",
            st.deleted_paths
        );
    }

    #[test]
    fn r2_vis_b_014_reconcile_recreates_pod_when_ui_proxy_origin_env_diverges_and_preserves_pvc() {
        let dir = tempfile::tempdir().unwrap();
        let ws_id = Uuid::new_v4();
        let workload_name = workspace_workload_name(ws_id);
        let mut rec = sample_record(ws_id, &workload_name);
        // Simulate a workspace record that previously persisted a LAN `.home.arpa` return_url.
        rec.c14_relay_config.return_url =
            Some("https://ai-guard.qa.k8s.home.arpa/workspaces".into());

        let existing_pvc = build_kubernetes_workspace_pvc_with_access_mode(
            TEST_NS,
            &rec,
            "ws-sc",
            PVC_ACCESS_MODE_RWOP,
        );
        let stale_pod = build_kubernetes_workspace_pod(
            TEST_NS,
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            None,
            &format!("{workload_name}-hmac"),
            Some("https://ws-ai-guard.qa.k8s.home.arpa"),
        )
        .expect("stale LAN pod manifest");

        let state = Arc::new(Mutex::new(MockApiState {
            pods: HashMap::from([(workload_name.clone(), stale_pod)]),
            pvcs: HashMap::from([(rec.volume_name.clone(), existing_pvc)]),
            ..Default::default()
        }));

        let (backend, _srv) = spawn_mock_k8s(dir.path(), Arc::clone(&state));
        let backend = backend
            .with_ui_proxy_origin(Some("https://ws-ai-guard.cloud.demo.ovpt.ai".into()))
            .with_ready_timeouts(Duration::from_secs(5), Duration::from_millis(10));

        // 1. Divergence is detected on the stale LAN pod.
        assert!(
            backend
                .workload_env_diverges(&rec)
                .expect("env divergence check"),
            "R2-VIS-B-014: stale .home.arpa UNLEASH_WEB_PUBLIC_ORIGIN must be detected as diverged"
        );

        // 2. Reconciling cleanly recreates the Pod with public demo env while preserving the PVC.
        let recreated = backend
            .reconcile_workspace_pod_if_env_diverges(&rec, &[0x42u8; 32])
            .expect("reconcile diverged pod");
        assert_eq!(recreated.as_deref(), Some("http://10.42.9.88:3000"));

        {
            let st = state.lock().unwrap();
            let expected_pod_del = format!("/api/v1/namespaces/{TEST_NS}/pods/{workload_name}");
            assert!(
                st.deleted_paths.contains(&expected_pod_del),
                "R2-VIS-B-014: stale pod must be deleted before recreation; deleted={:?}",
                st.deleted_paths
            );
            assert!(
                !st.deleted_paths
                    .iter()
                    .any(|p| p.contains("persistentvolumeclaims")),
                "R2-VIS-B-014: PVC /workspace MUST NEVER be deleted during pod reconciliation; deleted={:?}",
                st.deleted_paths
            );
            assert!(
                st.pvcs.contains_key(&rec.volume_name),
                "R2-VIS-B-014: existing PVC must remain intact"
            );
            assert_eq!(st.posted_pods.len(), 1);
            let env_list = st.posted_pods[0]["spec"]["containers"][0]["env"]
                .as_array()
                .expect("container env");
            let find_env = |key: &str| {
                env_list
                    .iter()
                    .find(|e| e["name"].as_str() == Some(key))
                    .and_then(|e| e["value"].as_str())
                    .map(str::to_owned)
            };
            assert_eq!(
                find_env("UNLEASH_WEB_PUBLIC_ORIGIN").as_deref(),
                Some("https://ws-ai-guard.cloud.demo.ovpt.ai"),
                "R2-VIS-B-014: recreated pod must carry public demo UNLEASH_WEB_PUBLIC_ORIGIN"
            );
            assert_eq!(
                find_env("UNLEASH_RETURN_URL").as_deref(),
                Some("https://ai-guard.cloud.demo.ovpt.ai/workspaces"),
                "R2-VIS-B-014: recreated pod must carry public demo UNLEASH_RETURN_URL without .home.arpa"
            );
            assert!(
                env_list.iter().all(|e| {
                    e["value"]
                        .as_str()
                        .is_none_or(|v| !v.contains(".home.arpa"))
                }),
                "R2-VIS-B-014: zero .home.arpa value may appear in demo pod env"
            );
        }

        // 3. Second reconcile pass sees matching env -> no-op (zero extra pod deletion/creation).
        assert!(
            !backend
                .workload_env_diverges(&rec)
                .expect("aligned pod check"),
            "R2-VIS-B-014: recreated pod with matching env must not diverge"
        );
        let noop = backend
            .reconcile_workspace_pod_if_env_diverges(&rec, &[0x42u8; 32])
            .expect("aligned reconcile no-op");
        assert_eq!(noop, None);
        assert_eq!(state.lock().unwrap().posted_pods.len(), 1);
    }

    #[test]
    fn fb01_fb02_worker_aifm_public_url_derivation_and_guard_ca_projection() {
        // 1. Dynamic lane derivation (Cloud Demo, Airgap Demo, QA/DEV LAN, per-workspace template).
        assert_eq!(
            derive_aifm_public_url_from_ui_proxy_origin("https://ws-ai-guard.cloud.demo.ovpt.ai")
                .as_deref(),
            Some("https://aifm.cloud.demo.ovpt.ai")
        );
        assert_eq!(
            derive_aifm_public_url_from_ui_proxy_origin("https://ws-ai-guard.airgap.demo.ovpt.ai")
                .as_deref(),
            Some("https://aifm.airgap.demo.ovpt.ai")
        );
        assert_eq!(
            derive_aifm_public_url_from_ui_proxy_origin(
                "https://ws-ai-guard-airgap.qa.k8s.home.arpa"
            )
            .as_deref(),
            Some("https://aifm-airgap.qa.k8s.home.arpa")
        );
        assert_eq!(
            derive_aifm_public_url_from_ui_proxy_origin("https://ws-ai-guard.dev.k8s.home.arpa")
                .as_deref(),
            Some("https://aifm.dev.k8s.home.arpa")
        );
        assert_eq!(
            derive_aifm_public_url_from_ui_proxy_origin(
                "https://{workspace}.ws-ai-guard.cloud.demo.ovpt.ai"
            )
            .as_deref(),
            Some("https://aifm.cloud.demo.ovpt.ai")
        );

        // 2. Override sanitization rejects ai-guard origins, http://, credentials, arbitrary paths;
        //    normalizes trailing /skills to canonical origin.
        assert_eq!(
            sanitize_aifm_public_url("https://aifm.cloud.demo.ovpt.ai/skills").as_deref(),
            Some("https://aifm.cloud.demo.ovpt.ai")
        );
        assert_eq!(
            sanitize_aifm_public_url("https://ai-guard.cloud.demo.ovpt.ai"),
            None
        );
        assert_eq!(
            sanitize_aifm_public_url("https://ws-ai-guard.cloud.demo.ovpt.ai"),
            None
        );
        assert_eq!(
            sanitize_aifm_public_url("http://aifm.cloud.demo.ovpt.ai"),
            None
        );
        assert_eq!(
            sanitize_aifm_public_url("https://aifm.cloud.demo.ovpt.ai/contexts"),
            None
        );

        // 3. Anti-leak guards: never leak .home.arpa on public demo or .cloud. on airgap!
        assert_eq!(
            resolve_worker_aifm_public_url(
                Some("https://aifm.qa.k8s.home.arpa"),
                Some("https://ws-ai-guard.cloud.demo.ovpt.ai"),
            )
            .as_deref(),
            Some("https://aifm.cloud.demo.ovpt.ai")
        );
        assert_eq!(
            resolve_worker_aifm_public_url(
                Some("https://aifm.cloud.demo.ovpt.ai"),
                Some("https://ws-ai-guard.airgap.demo.ovpt.ai"),
            )
            .as_deref(),
            Some("https://aifm.airgap.demo.ovpt.ai")
        );

        // 4. Worker env + K8s pod projection (UNLEASH_AIFM_PUBLIC_URL + guard-ca.crt).
        let rec = sample_record(Uuid::new_v4(), "aig-pw-ws-fb02");
        let env = build_zero_secret_worker_env_with_aifm_public_url(
            &rec,
            Some("https://ws-ai-guard.cloud.demo.ovpt.ai"),
            None,
        )
        .expect("zero-secret worker env");
        assert_eq!(
            env.get("UNLEASH_AIFM_PUBLIC_URL").map(String::as_str),
            Some("https://aifm.cloud.demo.ovpt.ai")
        );

        let pod = build_kubernetes_workspace_pod_with_options(
            "ai-guard",
            &rec,
            "ai-guard-unleash-workspace-worker",
            "gvisor",
            Some("unleash-worker-mtls"),
            "aig-pw-test-hmac",
            Some("https://ws-ai-guard.cloud.demo.ovpt.ai"),
            None,
            true,
            1000,
            1000,
        )
        .expect("k8s pod with guard-ca.crt");
        let mtls_sources = pod["spec"]["volumes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == "worker-mtls")
            .unwrap()["projected"]["sources"]
            .as_array()
            .unwrap();
        let proxy_items = mtls_sources[1]["secret"]["items"].as_array().unwrap();
        assert!(
            proxy_items
                .iter()
                .any(|item| item["key"] == "guard-ca.crt" && item["path"] == "guard-ca.crt"),
            "FB-01: projected worker-mtls volume must mount guard-ca.crt when enabled"
        );

        // 5. Public CA reader accepts certificates and strictly rejects any PEM with PRIVATE KEY.
        let dir = tempfile::tempdir().unwrap();
        let good_ca = dir.path().join("ca.crt");
        std::fs::write(
            &good_ca,
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        )
        .unwrap();
        assert!(read_public_ca_pem_file(&good_ca).is_some());

        let bad_key = dir.path().join("leaked.pem");
        std::fs::write(
            &bad_key,
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n",
        )
        .unwrap();
        assert_eq!(
            read_public_ca_pem_file(&bad_key),
            None,
            "FB-01: PEM containing PRIVATE KEY must NEVER be projected into workspace Secret"
        );
    }
}

#[cfg(test)]
#[path = "cldb_189_tests.rs"]
mod cldb_189_tests;

#[cfg(test)]
#[path = "cldb_194_tests.rs"]
mod cldb_194_tests;
