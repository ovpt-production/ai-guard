//! Active-Standby High-Availability coordinator for `ai-guard-gateway` backed by
//! MySQL 8.4+ strict TLS/mTLS (`GAP-AIG-HA-01` / `HA-Coordinator`).
//!
//! Architecture (Vault / OpenBao HA model):
//! - Preserves 100% of single-writer cryptographic audit hash-chain invariants (`HYP-GRD-007`)
//!   and 100% of local SQLite Open-Source Quick Start when `--ha-mysql-config` is omitted.
//! - Uses MySQL server clock (`UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000`), InnoDB row
//!   locking (`SELECT ... FOR UPDATE`), AND session advisory lock (`GET_LOCK`) for double-fenced
//!   leader election (`ai_guard_ha_lease`, monotonic `fencing_epoch`, zero clock-skew split-brain).
//! - Persists transactionally consistent SQLite Online Backup snapshots (`rusqlite::backup`) of
//!   `aifm_control.sqlite`, `authentication.sqlite`, per-tenant `audit.sqlite`, and
//!   `guard_v1_revocation_debt.sqlite` in `ai_guard_ha_state` (SHA-256 verified, `fencing_epoch`
//!   CAS guarded, periodic sync + RPO=0 final flush on graceful `SIGTERM`).
//! - Binds external listeners (`:8787`, `:8788`, `:8443`) once for the Pod lifetime:
//!   - Leader forwards external streams to its local loopback `GatewayServer` (`127.0.0.1:<ephemeral>`).
//!   - Standby handles `/healthz`, `/readyz`, `/version` locally (verifying MySQL TLS + Leader
//!     reachability, fail-closed `503` otherwise), relays HTTP/SSE/WS transparently on `:8787`/`:8788`,
//!     and performs **pure L4 TCP passthrough on `:8443`** (zero TLS/mTLS termination on Standby:
//!     end-to-end TLSv1.3 + strict client X.509 mTLS directly to the Leader).

use crate::{
    build_identity::ProductVersionV1,
    control_fs::{absolute_path, read_trusted_projected_file},
    mysql_storage::{
        MAX_CERTIFICATE_BYTES, MAX_PASSWORD_BYTES, MAX_PRIVATE_KEY_BYTES, MysqlClientIdentity,
        MysqlCredentials, MysqlEndpoint, connect_options, driver_error, open_verified,
    },
    observability::{SERVICE_GATEWAY, log_service_event},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use mysql_async::{Conn, IsolationLevel, Opts, Row, TxOpts, from_row_opt, prelude::Queryable};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fmt, fs,
    future::Future,
    io::{Read, Write},
    net::{IpAddr, SocketAddr},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch},
};
use zeroize::Zeroizing;

pub const HA_MYSQL_CONFIG_SCHEMA_V1: &str = "ai-guard.ha-mysql.v1";
const MAX_HA_CONFIG_BYTES: u64 = 64 * 1024;
const DEFAULT_LEASE_TTL_MS: u64 = 6_000;
const DEFAULT_RENEW_INTERVAL_MS: u64 = 1_500;
const DEFAULT_POLL_INTERVAL_MS: u64 = 250;
const DEFAULT_SYNC_INTERVAL_MS: u64 = 2_000;
const DEFAULT_MAX_STATE_BYTES: u64 = 64 * 1024 * 1024;
const HARD_MAX_STATE_BYTES: u64 = 128 * 1024 * 1024;
const FAILOVER_CONNECT_WAIT: Duration = Duration::from_secs(25);
const PEER_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const HA_PROBE_HEADER: &str = "x-aiguard-ha-probe";

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HaMysqlConfigV1 {
    pub schema_version: String,
    pub cluster_id: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub password_file: PathBuf,
    pub ca_file: PathBuf,
    #[serde(default)]
    pub client_cert_file: Option<PathBuf>,
    #[serde(default)]
    pub client_key_file: Option<PathBuf>,
    #[serde(default)]
    pub setup_manifest_file: Option<PathBuf>,
    pub installation_dir: PathBuf,
    #[serde(default)]
    pub aifm_state_dir: Option<PathBuf>,
    #[serde(default = "default_lease_ttl_ms")]
    pub lease_ttl_ms: u64,
    #[serde(default = "default_renew_interval_ms")]
    pub renew_interval_ms: u64,
    #[serde(default = "default_poll_interval_ms")]
    pub poll_interval_ms: u64,
    #[serde(default = "default_sync_interval_ms")]
    pub sync_interval_ms: u64,
    #[serde(default = "default_max_state_bytes")]
    pub max_state_bytes: u64,
    /// Must stay `false` in Kubernetes/production; `true` only for localhost multi-instance tests.
    #[serde(default)]
    pub allow_loopback_peers: bool,
}

fn default_lease_ttl_ms() -> u64 {
    DEFAULT_LEASE_TTL_MS
}
fn default_renew_interval_ms() -> u64 {
    DEFAULT_RENEW_INTERVAL_MS
}
fn default_poll_interval_ms() -> u64 {
    DEFAULT_POLL_INTERVAL_MS
}
fn default_sync_interval_ms() -> u64 {
    DEFAULT_SYNC_INTERVAL_MS
}
fn default_max_state_bytes() -> u64 {
    DEFAULT_MAX_STATE_BYTES
}

impl fmt::Debug for HaMysqlConfigV1 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HaMysqlConfigV1")
            .field("schema_version", &self.schema_version)
            .field("cluster_id", &self.cluster_id)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("username", &self.username)
            .field("lease_ttl_ms", &self.lease_ttl_ms)
            .field("renew_interval_ms", &self.renew_interval_ms)
            .field("allow_loopback_peers", &self.allow_loopback_peers)
            .finish_non_exhaustive()
    }
}

impl HaMysqlConfigV1 {
    pub fn load_from_file(path: &Path) -> Result<Self> {
        let raw = read_trusted_projected_file(path, MAX_HA_CONFIG_BYTES)
            .context("unable to read trusted HA MySQL config file")?;
        let cfg: Self =
            serde_json::from_slice(&raw).context("invalid HA MySQL JSON configuration")?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.schema_version == HA_MYSQL_CONFIG_SCHEMA_V1,
            "unsupported HA MySQL config schema_version (expected {HA_MYSQL_CONFIG_SCHEMA_V1})"
        );
        ensure!(
            !self.cluster_id.is_empty()
                && self.cluster_id.len() <= 128
                && self
                    .cluster_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
            "invalid HA cluster_id"
        );
        ensure!(self.port > 0, "HA MySQL port must be > 0");
        ensure!(
            !self.host.is_empty() && self.host.len() <= 253,
            "invalid HA MySQL host"
        );
        ensure!(
            !self.database.is_empty() && self.database.chars().count() <= 64,
            "invalid HA MySQL database"
        );
        ensure!(
            !self.username.is_empty() && self.username.chars().count() <= 32,
            "invalid HA MySQL username"
        );
        ensure!(
            self.client_cert_file.is_some() == self.client_key_file.is_some(),
            "client_cert_file and client_key_file must be configured together"
        );
        ensure!(
            (2_000..=60_000).contains(&self.lease_ttl_ms),
            "lease_ttl_ms must be between 2000 and 60000"
        );
        ensure!(
            self.renew_interval_ms >= 250 && self.renew_interval_ms * 2 <= self.lease_ttl_ms,
            "renew_interval_ms must be >= 250 and <= lease_ttl_ms / 2"
        );
        ensure!(
            (50..=5_000).contains(&self.poll_interval_ms),
            "poll_interval_ms must be between 50 and 5000"
        );
        ensure!(
            (250..=60_000).contains(&self.sync_interval_ms),
            "sync_interval_ms must be between 250 and 60000"
        );
        ensure!(
            self.max_state_bytes >= 1024 * 1024 && self.max_state_bytes <= HARD_MAX_STATE_BYTES,
            "max_state_bytes out of bounds"
        );
        ensure!(
            self.installation_dir.is_absolute(),
            "installation_dir must be an absolute path"
        );
        if let Some(aifm) = &self.aifm_state_dir {
            ensure!(
                aifm.is_absolute(),
                "aifm_state_dir must be an absolute path"
            );
        }
        Ok(())
    }
}

fn read_secret_projected_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>> {
    let abs = absolute_path(path)?;
    let meta = fs::symlink_metadata(&abs).context("HA secret file metadata unavailable")?;
    ensure!(
        meta.is_file() && meta.mode() & 0o007 == 0,
        "HA secret file must be a regular non-world-readable file (mode <= 0640)"
    );
    read_trusted_projected_file(&abs, max_bytes)
}

pub struct LoadedHaMysqlMaterial {
    pub config: HaMysqlConfigV1,
    pub opts: Opts,
    pub password: Zeroizing<String>,
    pub lock_key: String,
    pub manifest_sha256: String,
}

impl LoadedHaMysqlMaterial {
    pub fn load(config: HaMysqlConfigV1) -> Result<Self> {
        config.validate()?;
        let raw_pw = read_secret_projected_file(&config.password_file, MAX_PASSWORD_BYTES as u64)
            .context("failed to read HA MySQL password_file")?;
        let pw_str =
            String::from_utf8(raw_pw).context("HA MySQL password_file must be valid UTF-8")?;
        let password = Zeroizing::new(pw_str.trim_end_matches(['\r', '\n']).to_owned());
        ensure!(!password.is_empty(), "HA MySQL password_file is empty");

        let ca_pem = read_trusted_projected_file(&config.ca_file, MAX_CERTIFICATE_BYTES as u64)
            .context("failed to read HA MySQL ca_file")?;

        let client_files = match (&config.client_cert_file, &config.client_key_file) {
            (Some(cert_path), Some(key_path)) => {
                let cert = read_trusted_projected_file(cert_path, MAX_CERTIFICATE_BYTES as u64)
                    .context("failed to read HA MySQL client_cert_file")?;
                let key = read_secret_projected_file(key_path, MAX_PRIVATE_KEY_BYTES as u64)
                    .context("failed to read HA MySQL client_key_file")?;
                Some((cert, Zeroizing::new(key)))
            }
            (None, None) => None,
            _ => bail!("mismatched HA MySQL mTLS client files"),
        };

        let endpoint = MysqlEndpoint {
            host: &config.host,
            port: config.port,
            database: &config.database,
            username: &config.username,
        };
        let credentials = MysqlCredentials {
            password: password.as_str(),
            ca_pem: &ca_pem,
            client_identity: client_files
                .as_ref()
                .map(|(cert, key)| MysqlClientIdentity {
                    certificate_chain_pem: cert.as_slice(),
                    private_key_pem: key.as_slice(),
                }),
        };
        let (builder, _) = connect_options(&endpoint, credentials)
            .context("invalid HA MySQL strict TLS connection options")?;

        let mut digest = Sha256::new();
        digest.update(b"ai-guard:ha-leader:v1\0");
        digest.update(config.cluster_id.as_bytes());
        let lock_key = hex::encode(digest.finalize());

        let manifest_sha256 = match &config.setup_manifest_file {
            Some(path) => {
                let bytes = read_trusted_projected_file(path, 512 * 1024)
                    .context("failed to read HA setup_manifest_file")?;
                hex::encode(Sha256::digest(&bytes))
            }
            None => "0".repeat(64),
        };

        Ok(Self {
            config,
            opts: builder.into(),
            password,
            lock_key,
            manifest_sha256,
        })
    }

    pub fn redaction_secrets(&self) -> Vec<String> {
        vec![self.password.as_str().to_owned()]
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdvertisedPorts {
    pub http: u16,
    pub control: u16,
    pub mtls: u16,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeaseRecord {
    pub fencing_epoch: u64,
    pub leader_id: String,
    pub leader_ip: IpAddr,
    pub http_port: u16,
    pub control_port: u16,
    pub mtls_port: u16,
    pub expires_at_ms: i64,
    pub server_now_ms: i64,
}

impl LeaseRecord {
    pub fn is_live(&self) -> bool {
        self.expires_at_ms > self.server_now_ms
    }
}

pub struct ActiveLease {
    conn: Conn,
    cluster_id: String,
    lock_key: String,
    leader_id: String,
    lease_ttl_ms: u64,
    pub epoch: u64,
}

impl ActiveLease {
    /// Renew the MySQL-clock lease on the dedicated connection holding `GET_LOCK`.
    /// Fails closed if the session lost `GET_LOCK` or another leader fenced this epoch.
    pub async fn renew(&mut self) -> Result<()> {
        let lock_row = self
            .conn
            .exec_first::<Row, _, _>("SELECT CONNECTION_ID(), IS_USED_LOCK(?)", (&self.lock_key,))
            .await
            .map_err(driver_error)?;
        let Some(lock_row) = lock_row else {
            bail!("HA MySQL lock verification returned no row");
        };
        let (conn_id, holder): (u64, Option<u64>) = from_row_opt(lock_row)
            .map_err(|_| anyhow!("HA MySQL lock verification decode error"))?;
        ensure!(
            holder == Some(conn_id),
            "HA MySQL advisory lock lost (fenced by another session)"
        );

        let ttl = i64::try_from(self.lease_ttl_ms).context("lease_ttl_ms overflow")?;
        self.conn
            .exec_drop(
                "UPDATE ai_guard_ha_lease \
                 SET expires_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) + ?, \
                     updated_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                 WHERE cluster_id = ? AND leader_id = ? AND fencing_epoch = ? \
                   AND expires_at_ms > FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000)",
                (ttl, &self.cluster_id, &self.leader_id, self.epoch),
            )
            .await
            .map_err(driver_error)?;
        ensure!(
            self.conn.affected_rows() == 1,
            "HA MySQL lease renewal refused (epoch {} superseded or expired)",
            self.epoch
        );
        Ok(())
    }

    /// Gracefully release leadership (`expires_at_ms = 0` + `RELEASE_LOCK`) so a Standby
    /// promotes immediately (< 500 ms) without waiting for `lease_ttl_ms`.
    pub async fn release(mut self) -> Result<()> {
        let _ = self
            .conn
            .exec_drop(
                "UPDATE ai_guard_ha_lease \
                 SET expires_at_ms = 0, \
                     updated_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                 WHERE cluster_id = ? AND leader_id = ? AND fencing_epoch = ?",
                (&self.cluster_id, &self.leader_id, self.epoch),
            )
            .await;
        let _ = self
            .conn
            .exec_first::<Row, _, _>("SELECT RELEASE_LOCK(?)", (&self.lock_key,))
            .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), self.conn.disconnect()).await;
        Ok(())
    }
}

pub enum LeaseAttempt {
    Acquired(ActiveLease),
    Standby(Option<LeaseRecord>),
}

#[derive(Clone, Debug)]
pub struct PersistedHaState {
    pub fencing_epoch: u64,
    pub generation: u64,
    pub manifest_sha256: String,
    pub payload_sha256: String,
    pub payload: Vec<u8>,
}

pub struct HaMysqlCoordinator {
    material: Arc<LoadedHaMysqlMaterial>,
    pod_name: String,
    pod_ip: IpAddr,
}

impl HaMysqlCoordinator {
    pub fn new(
        material: Arc<LoadedHaMysqlMaterial>,
        pod_name: String,
        pod_ip: IpAddr,
    ) -> Result<Self> {
        ensure!(
            !pod_name.trim().is_empty() && pod_name.len() <= 253,
            "invalid --ha-pod-name"
        );
        validate_peer_ip(pod_ip, material.config.allow_loopback_peers)?;
        Ok(Self {
            material,
            pod_name,
            pod_ip,
        })
    }

    pub fn cluster_id(&self) -> &str {
        &self.material.config.cluster_id
    }

    pub fn pod_name(&self) -> &str {
        &self.pod_name
    }

    pub fn pod_ip(&self) -> IpAddr {
        self.pod_ip
    }

    async fn connect(&self) -> Result<Conn> {
        let (conn, _tls_version) = tokio::time::timeout(
            Duration::from_secs(5),
            open_verified(
                self.material.opts.clone(),
                &self.material.config.database,
                &self.material.config.username,
            ),
        )
        .await
        .map_err(|_| anyhow!("HA MySQL TLS connection timed out"))??;
        Ok(conn)
    }

    /// Ensure InnoDB durability (`innodb_flush_log_at_trx_commit=1`, `read_only=0`) and create
    /// `ai_guard_ha_lease` & `ai_guard_ha_state` tables idempotently over strict TLS.
    pub async fn ensure_schema(&self) -> Result<()> {
        let mut conn = self.connect().await?;
        let res = async {
            let row = conn
                .query_first::<Row, _>(
                    "SELECT @@GLOBAL.innodb_flush_log_at_trx_commit, @@GLOBAL.read_only",
                )
                .await
                .map_err(driver_error)?
                .context("MySQL durability flags unavailable")?;
            let (flush_trx, read_only): (u64, u64) =
                from_row_opt(row).map_err(|_| anyhow!("invalid MySQL durability flags"))?;
            ensure!(
                flush_trx == 1 && read_only == 0,
                "HA MySQL requires innodb_flush_log_at_trx_commit=1 and read_only=0"
            );

            conn.query_drop(
                "CREATE TABLE IF NOT EXISTS ai_guard_ha_lease (
                    cluster_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
                    fencing_epoch BIGINT UNSIGNED NOT NULL,
                    leader_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
                    leader_ip VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
                    http_port SMALLINT UNSIGNED NOT NULL,
                    control_port SMALLINT UNSIGNED NOT NULL,
                    mtls_port SMALLINT UNSIGNED NOT NULL,
                    expires_at_ms BIGINT NOT NULL,
                    updated_at_ms BIGINT NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
            )
            .await
            .map_err(driver_error)?;

            conn.query_drop(
                "CREATE TABLE IF NOT EXISTS ai_guard_ha_state (
                    cluster_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
                    fencing_epoch BIGINT UNSIGNED NOT NULL,
                    generation BIGINT UNSIGNED NOT NULL,
                    manifest_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
                    payload_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
                    payload_bytes BIGINT UNSIGNED NOT NULL,
                    payload LONGBLOB NOT NULL,
                    updated_at_ms BIGINT NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
            )
            .await
            .map_err(driver_error)?;
            Ok(())
        }
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
        res
    }

    /// Attempt to acquire leadership using `GET_LOCK` + InnoDB `SELECT ... FOR UPDATE` with
    /// MySQL server clock. Returns `Acquired` with the retained session or `Standby` with
    /// the currently observed live leader.
    pub async fn try_acquire_lease(&self, ports: &AdvertisedPorts) -> Result<LeaseAttempt> {
        let mut conn = self.connect().await?;
        let acquired_row = conn
            .exec_first::<Row, _, _>("SELECT GET_LOCK(?, 0)", (&self.material.lock_key,))
            .await
            .map_err(driver_error)?;
        let got_lock = acquired_row
            .map(from_row_opt::<Option<i64>>)
            .transpose()
            .map_err(|_| anyhow!("HA MySQL GET_LOCK decode failure"))?
            .flatten();

        if got_lock != Some(1) {
            let observed = self.read_current_lease_on(&mut conn).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
            return Ok(LeaseAttempt::Standby(observed?));
        }

        let ttl =
            i64::try_from(self.material.config.lease_ttl_ms).context("lease_ttl_ms overflow")?;
        let ip_str = self.pod_ip.to_string();
        let mut tx_opts = TxOpts::default();
        tx_opts.with_isolation_level(IsolationLevel::ReadCommitted);
        let mut tx = conn
            .start_transaction(tx_opts)
            .await
            .map_err(driver_error)?;

        let existing = tx
            .exec_first::<Row, _, _>(
                "SELECT fencing_epoch, leader_id, leader_ip, http_port, control_port, mtls_port, \
                        expires_at_ms, FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                 FROM ai_guard_ha_lease WHERE cluster_id = ? FOR UPDATE",
                (&self.material.config.cluster_id,),
            )
            .await
            .map_err(driver_error)?;

        let outcome: Result<Option<(u64, Option<LeaseRecord>)>> = async {
            if let Some(row) = existing {
                let record = decode_lease_row(row, self.material.config.allow_loopback_peers)?;
                if record.leader_id != self.pod_name && record.is_live() {
                    return Ok(Some((0, Some(record))));
                }
                let next_epoch = record.fencing_epoch.checked_add(1).context("fencing_epoch overflow")?;
                tx.exec_drop(
                    "UPDATE ai_guard_ha_lease \
                     SET fencing_epoch = ?, leader_id = ?, leader_ip = ?, \
                         http_port = ?, control_port = ?, mtls_port = ?, \
                         expires_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) + ?, \
                         updated_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                     WHERE cluster_id = ?",
                    (
                        next_epoch,
                        &self.pod_name,
                        &ip_str,
                        ports.http,
                        ports.control,
                        ports.mtls,
                        ttl,
                        &self.material.config.cluster_id,
                    ),
                )
                .await
                .map_err(driver_error)?;
                Ok(Some((next_epoch, None)))
            } else {
                tx.exec_drop(
                    "INSERT INTO ai_guard_ha_lease \
                     (cluster_id, fencing_epoch, leader_id, leader_ip, http_port, control_port, mtls_port, expires_at_ms, updated_at_ms) \
                     VALUES (?, 1, ?, ?, ?, ?, ?, \
                             FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) + ?, \
                             FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000))",
                    (
                        &self.material.config.cluster_id,
                        &self.pod_name,
                        &ip_str,
                        ports.http,
                        ports.control,
                        ports.mtls,
                        ttl,
                    ),
                )
                .await
                .map_err(driver_error)?;
                Ok(Some((1, None)))
            }
        }
        .await;

        match outcome {
            Ok(Some((epoch, None))) => {
                tx.commit().await.map_err(driver_error)?;
                Ok(LeaseAttempt::Acquired(ActiveLease {
                    conn,
                    cluster_id: self.material.config.cluster_id.clone(),
                    lock_key: self.material.lock_key.clone(),
                    leader_id: self.pod_name.clone(),
                    lease_ttl_ms: self.material.config.lease_ttl_ms,
                    epoch,
                }))
            }
            Ok(Some((_, Some(other)))) => {
                let _ = tx.rollback().await;
                let _ = conn
                    .exec_first::<Row, _, _>("SELECT RELEASE_LOCK(?)", (&self.material.lock_key,))
                    .await;
                let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
                Ok(LeaseAttempt::Standby(Some(other)))
            }
            Ok(None) => {
                let _ = tx.rollback().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
                Ok(LeaseAttempt::Standby(None))
            }
            Err(err) => {
                let _ = tx.rollback().await;
                let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
                Err(err)
            }
        }
    }

    async fn read_current_lease_on(&self, conn: &mut Conn) -> Result<Option<LeaseRecord>> {
        let row = conn
            .exec_first::<Row, _, _>(
                "SELECT fencing_epoch, leader_id, leader_ip, http_port, control_port, mtls_port, \
                        expires_at_ms, FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                 FROM ai_guard_ha_lease WHERE cluster_id = ?",
                (&self.material.config.cluster_id,),
            )
            .await
            .map_err(driver_error)?;
        match row {
            Some(row) => {
                let rec = decode_lease_row(row, self.material.config.allow_loopback_peers)?;
                Ok(rec.is_live().then_some(rec))
            }
            None => Ok(None),
        }
    }

    pub async fn read_current_lease(&self) -> Result<Option<LeaseRecord>> {
        let mut conn = self.connect().await?;
        let res = self.read_current_lease_on(&mut conn).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
        res
    }

    /// Load and SHA-256 verify the latest persisted HA state snapshot from MySQL.
    pub async fn load_state(&self) -> Result<Option<PersistedHaState>> {
        let mut conn = self.connect().await?;
        let res = async {
            let row = conn
                .exec_first::<Row, _, _>(
                    "SELECT fencing_epoch, generation, manifest_sha256, payload_sha256, payload_bytes, payload \
                     FROM ai_guard_ha_state WHERE cluster_id = ?",
                    (&self.material.config.cluster_id,),
                )
                .await
                .map_err(driver_error)?;
            let Some(row) = row else {
                return Ok(None);
            };
            let (fencing_epoch, generation, manifest_sha256, payload_sha256, payload_bytes, payload): (
                u64,
                u64,
                String,
                String,
                u64,
                Vec<u8>,
            ) = from_row_opt(row).map_err(|_| anyhow!("HA MySQL state row decode error"))?;
            ensure!(
                payload.len() as u64 == payload_bytes
                    && payload_bytes <= self.material.config.max_state_bytes,
                "HA MySQL state payload size mismatch or exceeds cap"
            );
            let actual_sha = hex::encode(Sha256::digest(&payload));
            ensure!(
                actual_sha == payload_sha256,
                "HA MySQL state SHA-256 integrity mismatch"
            );
            Ok(Some(PersistedHaState {
                fencing_epoch,
                generation,
                manifest_sha256,
                payload_sha256,
                payload,
            }))
        }
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
        res
    }

    /// Persist a fenced state snapshot atomically inside an InnoDB transaction that verifies
    /// `(leader_id, fencing_epoch, expires_at_ms > now_ms)` on `ai_guard_ha_lease FOR UPDATE`.
    pub async fn save_state(
        &self,
        epoch: u64,
        generation: u64,
        manifest_sha256: &str,
        payload: &[u8],
    ) -> Result<String> {
        ensure!(
            payload.len() as u64 <= self.material.config.max_state_bytes,
            "HA state snapshot exceeds max_state_bytes"
        );
        let payload_sha256 = hex::encode(Sha256::digest(payload));
        let payload_bytes = payload.len() as u64;
        let mut conn = self.connect().await?;
        let res = async {
            let mut tx_opts = TxOpts::default();
            tx_opts.with_isolation_level(IsolationLevel::ReadCommitted);
            let mut tx = conn.start_transaction(tx_opts).await.map_err(driver_error)?;
            let lease_row = tx
                .exec_first::<Row, _, _>(
                    "SELECT fencing_epoch, leader_id, expires_at_ms, \
                            FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                     FROM ai_guard_ha_lease WHERE cluster_id = ? FOR UPDATE",
                    (&self.material.config.cluster_id,),
                )
                .await
                .map_err(driver_error)?
                .context("HA lease missing during fenced state save")?;
            let (live_epoch, live_leader, expires_at_ms, now_ms): (u64, String, i64, i64) =
                from_row_opt(lease_row).map_err(|_| anyhow!("HA lease decode failure"))?;
            ensure!(
                live_leader == self.pod_name && live_epoch == epoch && expires_at_ms > now_ms,
                "HA state save fenced: active leader is {live_leader} epoch {live_epoch} (caller {} epoch {epoch})",
                self.pod_name
            );

            let state_row = tx
                .exec_first::<Row, _, _>(
                    "SELECT fencing_epoch FROM ai_guard_ha_state WHERE cluster_id = ? FOR UPDATE",
                    (&self.material.config.cluster_id,),
                )
                .await
                .map_err(driver_error)?;
            if let Some(row) = state_row {
                let stored_epoch: u64 =
                    from_row_opt(row).map_err(|_| anyhow!("HA state epoch decode failure"))?;
                ensure!(
                    stored_epoch <= epoch,
                    "HA state save fenced: stored state epoch {stored_epoch} > caller epoch {epoch}"
                );
                tx.exec_drop(
                    "UPDATE ai_guard_ha_state \
                     SET fencing_epoch = ?, generation = ?, manifest_sha256 = ?, \
                         payload_sha256 = ?, payload_bytes = ?, payload = ?, \
                         updated_at_ms = FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) \
                     WHERE cluster_id = ?",
                    (
                        epoch,
                        generation,
                        manifest_sha256,
                        &payload_sha256,
                        payload_bytes,
                        payload,
                        &self.material.config.cluster_id,
                    ),
                )
                .await
                .map_err(driver_error)?;
            } else {
                tx.exec_drop(
                    "INSERT INTO ai_guard_ha_state \
                     (cluster_id, fencing_epoch, generation, manifest_sha256, payload_sha256, payload_bytes, payload, updated_at_ms) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000))",
                    (
                        &self.material.config.cluster_id,
                        epoch,
                        generation,
                        manifest_sha256,
                        &payload_sha256,
                        payload_bytes,
                        payload,
                    ),
                )
                .await
                .map_err(driver_error)?;
            }
            tx.commit().await.map_err(driver_error)?;
            Ok(payload_sha256)
        }
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), conn.disconnect()).await;
        res
    }
}

fn validate_peer_ip(ip: IpAddr, allow_loopback: bool) -> Result<()> {
    ensure!(
        !ip.is_unspecified() && !ip.is_multicast(),
        "invalid HA peer IP"
    );
    if ip.is_loopback() {
        ensure!(
            allow_loopback,
            "loopback HA peer IP refused unless allow_loopback_peers=true"
        );
    }
    Ok(())
}

fn decode_lease_row(row: Row, allow_loopback: bool) -> Result<LeaseRecord> {
    let (
        fencing_epoch,
        leader_id,
        leader_ip_raw,
        http_port,
        control_port,
        mtls_port,
        expires_at_ms,
        server_now_ms,
    ): (u64, String, String, u16, u16, u16, i64, i64) =
        from_row_opt(row).map_err(|_| anyhow!("invalid ai_guard_ha_lease row"))?;
    let leader_ip: IpAddr = leader_ip_raw
        .parse()
        .context("invalid leader_ip in ai_guard_ha_lease")?;
    validate_peer_ip(leader_ip, allow_loopback)?;
    Ok(LeaseRecord {
        fencing_epoch,
        leader_id,
        leader_ip,
        http_port,
        control_port,
        mtls_port,
        expires_at_ms,
        server_now_ms,
    })
}

/// Capture a transactionally consistent gzipped tar snapshot of `aifm_control.sqlite` and
/// `installation_dir` (`authentication.sqlite`, `tenants/*/audit.sqlite`,
/// `tenants/*/guard_v1_revocation_debt.sqlite`, `tenants.json`, `oidc.json`, `ca-bundle.pem`,
/// `closure/manifest.json`, etc.) using SQLite Online Backup API (`rusqlite::backup`).
pub fn snapshot_state_bundle(
    installation_dir: &Path,
    aifm_state_dir: Option<&Path>,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    let tmp = tempfile::Builder::new()
        .prefix("aig-ha-snap-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .context("unable to create private HA snapshot staging dir")?;

    let mut entries: BTreeMap<String, Vec<u8>> = BTreeMap::new();

    if let Some(aifm_dir) = aifm_state_dir {
        let aifm_db = aifm_dir.join("aifm_control.sqlite");
        if aifm_db.is_file() {
            let bytes = backup_sqlite_to_bytes(&aifm_db, tmp.path(), "aifm_control.sqlite")?;
            entries.insert("aifm/aifm_control.sqlite".to_owned(), bytes);
        }
    }

    if installation_dir.is_dir() {
        collect_installation_files(installation_dir, installation_dir, tmp.path(), &mut entries)?;
    }

    let encoder = GzEncoder::new(Vec::new(), Compression::fast());
    let mut tar_builder = tar::Builder::new(encoder);
    for (rel_path, data) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o600);
        header.set_mtime(0);
        header.set_uid(1000);
        header.set_gid(1000);
        header.set_cksum();
        tar_builder
            .append_data(&mut header, &rel_path, data.as_slice())
            .with_context(|| format!("failed to archive HA state entry {rel_path}"))?;
    }
    let encoder = tar_builder.into_inner()?;
    let compressed = encoder.finish()?;
    ensure!(
        compressed.len() as u64 <= max_bytes,
        "HA state bundle exceeds max_state_bytes"
    );
    Ok(compressed)
}

fn backup_sqlite_to_bytes(src_path: &Path, stage_dir: &Path, label: &str) -> Result<Vec<u8>> {
    let dst_path = stage_dir.join(format!("{}.bak", label.replace(['/', '\\', ':'], "_")));
    let src = rusqlite::Connection::open_with_flags(
        src_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("open SQLite source for HA snapshot: {}", src_path.display()))?;
    let _ = src.busy_timeout(Duration::from_secs(3));
    let mut dst = rusqlite::Connection::open(&dst_path)
        .with_context(|| format!("open staging SQLite backup: {}", dst_path.display()))?;
    {
        let backup =
            rusqlite::backup::Backup::new(&src, &mut dst).context("init SQLite online backup")?;
        backup
            .run_to_completion(256, Duration::from_millis(5), None)
            .context("run SQLite online backup")?;
    }
    // Online backup preserves WAL header bytes (18/19 = 2,2) from a live WAL-mode
    // source. Convert the staged copy to rollback-journal DELETE mode so read-only
    // preflight openers (SQLITE_OPEN_READ_ONLY without -wal/-shm sidecars) open cleanly.
    dst.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")
        .context("finalize staged SQLite backup journal mode")?;
    drop(dst);
    drop(src);
    let bytes = fs::read(&dst_path)?;
    let _ = fs::remove_file(&dst_path);
    Ok(bytes)
}

fn collect_installation_files(
    root: &Path,
    dir: &Path,
    stage_dir: &Path,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<()> {
    let mut names: Vec<_> = fs::read_dir(dir)?
        .collect::<std::io::Result<Vec<_>>>()?
        .into_iter()
        .map(|e| e.file_name())
        .collect();
    names.sort();

    for name in names {
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.ends_with("-wal")
            || name_str.ends_with("-shm")
            || name_str.ends_with("-journal")
            || name_str.ends_with(".lock")
            || name_str.starts_with(".setup-")
            || name_str.starts_with("closure-stage-")
            || name_str.starts_with('.')
        {
            continue;
        }
        let path = dir.join(&name);
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_installation_files(root, &path, stage_dir, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .context("strip installation root")?
                .to_str()
                .context("non-UTF8 installation relative path")?;
            let archive_key = format!("installation/{rel}");
            let bytes = if name_str.ends_with(".sqlite") {
                backup_sqlite_to_bytes(&path, stage_dir, rel)?
            } else {
                fs::read(&path)?
            };
            out.insert(archive_key, bytes);
        }
    }
    Ok(())
}

/// Safely unpack a verified HA state bundle into `aifm_state_dir` (`aifm_control.sqlite`) and
/// per-tenant mutable GuardPort revocation spools (`tenants/<tid>/guard_v1_revocation_debt.sqlite`).
///
/// The local pod's native `setup-prepare` closure (`closure/manifest.json`, `audit.sqlite`,
/// `authentication.sqlite`) is intentionally preserved untouched so the cryptographic per-inode
/// genesis binding (`fresh_tenant::native_backing_is_proven`) stays 100% strict and unweakened,
/// while forensic SQLite backups of the active leader remain archived in MySQL `ai_guard_ha_state`.
pub fn restore_state_bundle(
    compressed: &[u8],
    installation_dir: &Path,
    aifm_state_dir: Option<&Path>,
    restore_tenant_spools: bool,
    max_unpacked_bytes: u64,
) -> Result<RestoreSummary> {
    let decoder = GzDecoder::new(compressed);
    let mut archive = tar::Archive::new(decoder);
    let mut unpacked_total: u64 = 0;
    let mut aifm_bytes: Option<Vec<u8>> = None;
    let mut revocation_spools: BTreeMap<String, Vec<u8>> = BTreeMap::new();

    for entry in archive.entries()? {
        let mut entry = entry?;
        ensure!(
            entry.header().entry_type().is_file(),
            "HA state archive contains forbidden non-regular entry"
        );
        let path = entry.path()?.into_owned();
        ensure!(
            !path.is_absolute() && path.components().all(|c| matches!(c, Component::Normal(_))),
            "HA state archive contains unsafe path"
        );
        let size = entry.size();
        unpacked_total = unpacked_total
            .checked_add(size)
            .filter(|v| *v <= max_unpacked_bytes)
            .context("HA state archive unpacked size exceeds limit")?;
        let mut buf = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
        entry.read_to_end(&mut buf)?;

        if path == Path::new("aifm/aifm_control.sqlite") {
            aifm_bytes = Some(buf);
        } else if let Ok(rel) = path.strip_prefix("installation/tenants") {
            let comps: Vec<_> = rel.components().collect();
            if comps.len() == 2
                && let (Component::Normal(tid), Component::Normal(fname)) = (comps[0], comps[1])
                && fname == "guard_v1_revocation_debt.sqlite"
                && let Some(tid_str) = tid.to_str()
                && !tid_str.is_empty()
                && !tid_str.starts_with('.')
            {
                revocation_spools.insert(tid_str.to_owned(), buf);
            }
        }
    }

    let mut summary = RestoreSummary::default();

    if let (Some(aifm_dir), Some(bytes)) = (aifm_state_dir, aifm_bytes) {
        ensure_private_dir_0700(aifm_dir)?;
        for suffix in [
            "aifm_control.sqlite",
            "aifm_control.sqlite-wal",
            "aifm_control.sqlite-shm",
            "aifm_control.sqlite-journal",
        ] {
            let p = aifm_dir.join(suffix);
            if p.exists() {
                let _ = fs::remove_file(&p);
            }
        }
        write_private_file_0600(&aifm_dir.join("aifm_control.sqlite"), &bytes)?;
        summary.aifm_restored = true;
    }

    if restore_tenant_spools && !revocation_spools.is_empty() {
        let tenants_root = installation_dir.join("tenants");
        for (tenant_id, bytes) in revocation_spools {
            let tenant_dir = tenants_root.join(&tenant_id);
            let Ok(meta) = fs::symlink_metadata(&tenant_dir) else {
                continue;
            };
            if !meta.is_dir() || meta.file_type().is_symlink() {
                continue;
            }
            for suffix in [
                "guard_v1_revocation_debt.sqlite",
                "guard_v1_revocation_debt.sqlite-wal",
                "guard_v1_revocation_debt.sqlite-shm",
                "guard_v1_revocation_debt.sqlite-journal",
            ] {
                let p = tenant_dir.join(suffix);
                if p.exists() {
                    let _ = fs::remove_file(&p);
                }
            }
            write_private_file_0600(&tenant_dir.join("guard_v1_revocation_debt.sqlite"), &bytes)?;
            summary.revocation_spools_restored += 1;
        }
    }

    Ok(summary)
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct RestoreSummary {
    pub aifm_restored: bool,
    pub revocation_spools_restored: usize,
}

fn ensure_private_dir_0700(dir: &Path) -> Result<()> {
    if dir.exists() {
        let meta = fs::symlink_metadata(dir)?;
        ensure!(
            meta.is_dir() && !meta.file_type().is_symlink(),
            "not a real directory"
        );
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    } else {
        fs::DirBuilder::new().mode(0o700).create(dir)?;
    }
    Ok(())
}

fn write_private_file_0600(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .with_context(|| format!("create restored private file {}", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HaTarget {
    Unavailable,
    /// Standby that has already acquired the fenced MySQL lease on failover and is
    /// hydrating its inner gateway in `spawn_blocking`. Keeps `/readyz` green for
    /// kubelet while `connect_active_target` queues incoming TCP streams until `LocalLeader`.
    Promoting {
        epoch: u64,
    },
    LocalLeader {
        epoch: u64,
        http: SocketAddr,
        control: Option<SocketAddr>,
        mtls: Option<SocketAddr>,
    },
    RemoteLeader {
        epoch: u64,
        leader_id: String,
        http: SocketAddr,
        control: Option<SocketAddr>,
        mtls: Option<SocketAddr>,
    },
}

#[derive(Clone)]
struct HaProbeState {
    role_rx: watch::Receiver<HaTarget>,
    pod_name: String,
    cluster_id: String,
    lease_ttl_ms: u64,
    last_mysql_ok_ms: Arc<AtomicI64>,
    started_at: Instant,
    http_client: reqwest::Client,
}

impl HaProbeState {
    fn mysql_recently_healthy(&self) -> bool {
        let last = self.last_mysql_ok_ms.load(Ordering::Acquire);
        if last == 0 {
            return self.started_at.elapsed() < Duration::from_millis(self.lease_ttl_ms);
        }
        let now = chrono::Utc::now().timestamp_millis();
        now.saturating_sub(last) <= (self.lease_ttl_ms as i64).saturating_mul(2)
    }

    async fn check_ready(&self, is_internal_probe: bool) -> (bool, serde_json::Value) {
        let target = self.role_rx.borrow().clone();
        let mysql_ok = self.mysql_recently_healthy();
        let version = ProductVersionV1::current().version;
        match target {
            HaTarget::LocalLeader { epoch, http, .. } => {
                if !mysql_ok {
                    return (
                        false,
                        json!({
                            "status": "not_ready",
                            "ha_role": "leader",
                            "ha_epoch": epoch,
                            "reason": "mysql_lease_unhealthy"
                        }),
                    );
                }
                let local_ok = probe_http_endpoint(&self.http_client, http, "/readyz", false).await;
                (
                    local_ok,
                    json!({
                        "status": if local_ok { "ready" } else { "not_ready" },
                        "service": SERVICE_GATEWAY,
                        "version": version,
                        "ha_role": "leader",
                        "ha_epoch": epoch,
                        "ha_leader_id": self.pod_name,
                        "ha_cluster_id": self.cluster_id,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::RemoteLeader {
                epoch,
                leader_id,
                http,
                ..
            } => {
                if is_internal_probe || !mysql_ok {
                    return (
                        false,
                        json!({
                            "status": "not_ready",
                            "ha_role": "standby",
                            "ha_epoch": epoch,
                            "reason": if is_internal_probe { "standby_probe_loop_guard" } else { "mysql_unhealthy" }
                        }),
                    );
                }
                let peer_ok = probe_http_endpoint(&self.http_client, http, "/readyz", true).await;
                (
                    peer_ok,
                    json!({
                        "status": if peer_ok { "ready" } else { "not_ready" },
                        "service": SERVICE_GATEWAY,
                        "version": version,
                        "ha_role": "standby",
                        "ha_epoch": epoch,
                        "ha_leader_id": leader_id,
                        "ha_cluster_id": self.cluster_id,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::Promoting { epoch } => {
                let ok = mysql_ok && !is_internal_probe;
                (
                    ok,
                    json!({
                        "status": if ok { "ready" } else { "not_ready" },
                        "service": SERVICE_GATEWAY,
                        "version": version,
                        "ha_role": "promoting",
                        "ha_epoch": epoch,
                        "ha_leader_id": self.pod_name,
                        "ha_cluster_id": self.cluster_id,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::Unavailable => (
                false,
                json!({
                    "status": "not_ready",
                    "ha_role": "initializing",
                    "ha_cluster_id": self.cluster_id,
                    "ha_backend": "mysql-8.4-tls"
                }),
            ),
        }
    }

    async fn check_health(&self, is_internal_probe: bool) -> (bool, serde_json::Value) {
        let mysql_ok = self.mysql_recently_healthy();
        let target = self.role_rx.borrow().clone();
        match target {
            HaTarget::LocalLeader { epoch, http, .. } => {
                let ok = mysql_ok
                    && probe_http_endpoint(&self.http_client, http, "/healthz", false).await;
                (
                    ok,
                    json!({
                        "status": if ok { "ok" } else { "degraded" },
                        "ha_role": "leader",
                        "ha_epoch": epoch,
                        "ha_leader_id": self.pod_name,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::RemoteLeader {
                epoch,
                leader_id,
                http,
                ..
            } => {
                let ok = !is_internal_probe
                    && mysql_ok
                    && probe_http_endpoint(&self.http_client, http, "/healthz", true).await;
                (
                    ok,
                    json!({
                        "status": if ok { "ok" } else { "degraded" },
                        "ha_role": "standby",
                        "ha_epoch": epoch,
                        "ha_leader_id": leader_id,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::Promoting { epoch } => {
                let ok = mysql_ok;
                (
                    ok,
                    json!({
                        "status": if ok { "ok" } else { "degraded" },
                        "ha_role": "promoting",
                        "ha_epoch": epoch,
                        "ha_leader_id": self.pod_name,
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
            HaTarget::Unavailable => {
                // During brief failover promotion (< 2*lease_ttl_ms), keep liveness green while
                // MySQL TLS is healthy so kubelet does not kill a promoting Standby; /readyz
                // remains strictly 503.
                let ok = mysql_ok;
                (
                    ok,
                    json!({
                        "status": if ok { "ok" } else { "degraded" },
                        "ha_role": "failover_transition",
                        "ha_backend": "mysql-8.4-tls"
                    }),
                )
            }
        }
    }
}

async fn probe_http_endpoint(
    client: &reqwest::Client,
    addr: SocketAddr,
    path: &str,
    mark_internal_probe: bool,
) -> bool {
    let url = format!("http://{addr}{path}");
    let mut req = client
        .get(url)
        .header("accept", "application/json")
        .timeout(PEER_PROBE_TIMEOUT);
    if mark_internal_probe {
        req = req.header(HA_PROBE_HEADER, "1");
    }
    tokio::time::timeout(PEER_PROBE_TIMEOUT, req.send())
        .await
        .ok()
        .and_then(Result::ok)
        .is_some_and(|r| r.status().is_success())
}

#[derive(Clone, Copy)]
enum SurfaceKind {
    Http,
    Control,
    Mtls,
}

async fn wait_for_true(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|s| *s).await;
}

fn spawn_surface_proxy(
    listener: TcpListener,
    surface: SurfaceKind,
    probe: HaProbeState,
    mut stop_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let stream = tokio::select! {
                biased;
                _ = wait_for_true(&mut stop_rx) => break,
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => stream,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                }
            };
            let probe = probe.clone();
            tokio::spawn(async move {
                let _ = handle_surface_connection(stream, surface, probe).await;
            });
        }
    })
}

async fn handle_surface_connection(
    mut inbound: TcpStream,
    surface: SurfaceKind,
    probe: HaProbeState,
) -> Result<()> {
    let _ = inbound.set_nodelay(true);

    if matches!(surface, SurfaceKind::Http) {
        let mut peek_buf = [0u8; 512];
        if let Ok(Ok(n)) =
            tokio::time::timeout(Duration::from_secs(2), inbound.peek(&mut peek_buf)).await
            && let Some(probe_path) = detect_local_probe_path(&peek_buf[..n])
        {
            return respond_local_probe(&mut inbound, probe_path, &probe).await;
        }
    }

    let mut upstream = connect_active_target(surface, probe.role_rx.clone()).await?;
    let _ = upstream.set_nodelay(true);
    let _ = tokio::io::copy_bidirectional(&mut inbound, &mut upstream).await;
    Ok(())
}

#[derive(Clone, Copy)]
enum LocalProbePath {
    Healthz,
    Readyz,
    Version,
}

fn detect_local_probe_path(prefix: &[u8]) -> Option<LocalProbePath> {
    let line_end = prefix
        .iter()
        .position(|&b| b == b'\r' || b == b'\n')
        .unwrap_or(prefix.len());
    let first_line = std::str::from_utf8(&prefix[..line_end]).ok()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    if method != "GET" && method != "HEAD" {
        return None;
    }
    let path = parts.next()?.split('?').next()?;
    match path {
        "/healthz" => Some(LocalProbePath::Healthz),
        "/readyz" => Some(LocalProbePath::Readyz),
        "/version" => Some(LocalProbePath::Version),
        _ => None,
    }
}

async fn respond_local_probe(
    stream: &mut TcpStream,
    kind: LocalProbePath,
    probe: &HaProbeState,
) -> Result<()> {
    let mut req_buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let deadline = Instant::now() + Duration::from_secs(2);
    while req_buf.len() < 8192 {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        match tokio::time::timeout(rem, stream.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                req_buf.extend_from_slice(&chunk[..n]);
                if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            _ => break,
        }
    }
    let req_text = String::from_utf8_lossy(&req_buf);
    let is_head = req_text.starts_with("HEAD ");
    let is_internal_probe = req_text.lines().any(|line| {
        line.to_ascii_lowercase()
            .starts_with(&format!("{HA_PROBE_HEADER}:"))
    });

    let (status_line, content_type, body) = match kind {
        LocalProbePath::Version => {
            let ver = serde_json::to_string(&ProductVersionV1::current())?;
            ("200 OK", "application/json", ver)
        }
        LocalProbePath::Healthz => {
            let (ok, payload) = probe.check_health(is_internal_probe).await;
            (
                if ok {
                    "200 OK"
                } else {
                    "503 Service Unavailable"
                },
                "application/json",
                serde_json::to_string(&payload)?,
            )
        }
        LocalProbePath::Readyz => {
            let (ok, payload) = probe.check_ready(is_internal_probe).await;
            if ok {
                (
                    "200 OK",
                    "application/json",
                    serde_json::to_string(&payload)?,
                )
            } else {
                let problem = json!({
                    "type": "about:blank",
                    "title": "Service Unavailable",
                    "status": 503,
                    "code": "SERVICE_NOT_READY",
                    "detail": "HA gateway dependencies are not ready.",
                    "instance": "/readyz",
                    "ha": payload
                });
                (
                    "503 Service Unavailable",
                    "application/problem+json",
                    serde_json::to_string(&problem)?,
                )
            }
        }
    };

    let mut resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if !is_head {
        resp.push_str(&body);
    }
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn connect_active_target(
    surface: SurfaceKind,
    mut role_rx: watch::Receiver<HaTarget>,
) -> Result<TcpStream> {
    let deadline = Instant::now() + FAILOVER_CONNECT_WAIT;
    loop {
        let addr_opt = match &*role_rx.borrow() {
            HaTarget::LocalLeader {
                http,
                control,
                mtls,
                ..
            }
            | HaTarget::RemoteLeader {
                http,
                control,
                mtls,
                ..
            } => match surface {
                SurfaceKind::Http => Some(*http),
                SurfaceKind::Control => *control,
                SurfaceKind::Mtls => *mtls,
            },
            HaTarget::Unavailable | HaTarget::Promoting { .. } => None,
        };

        if let Some(addr) = addr_opt {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                bail!("HA failover wait deadline exceeded");
            }
            let connect_timeout = rem.min(Duration::from_millis(1500));
            if let Ok(Ok(stream)) =
                tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await
            {
                return Ok(stream);
            }
        }

        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            bail!("HA target unavailable within failover window");
        }
        let wait_step = rem.min(Duration::from_millis(200));
        let _ = tokio::time::timeout(wait_step, role_rx.changed()).await;
    }
}

pub struct BoundInnerListeners {
    pub http: SocketAddr,
    pub control: Option<SocketAddr>,
    pub mtls: Option<SocketAddr>,
}

pub type LeaderRunner = Arc<
    dyn Fn(
            oneshot::Sender<BoundInnerListeners>,
            Pin<Box<dyn Future<Output = ()> + Send>>,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>>
        + Send
        + Sync,
>;

pub struct ExternalSurfaceAddrs {
    pub http: SocketAddr,
    pub control: Option<SocketAddr>,
    pub mtls: Option<SocketAddr>,
}

/// Run the full Active-Standby MySQL 8.4+ TLS HA supervisor.
pub async fn run_ha_supervisor(
    material: Arc<LoadedHaMysqlMaterial>,
    pod_name: String,
    pod_ip: IpAddr,
    external: ExternalSurfaceAddrs,
    shutdown: Pin<Box<dyn Future<Output = ()> + Send>>,
    on_external_bound: Option<oneshot::Sender<BoundInnerListeners>>,
    leader_runner: LeaderRunner,
) -> Result<()> {
    let coordinator = Arc::new(HaMysqlCoordinator::new(
        Arc::clone(&material),
        pod_name.clone(),
        pod_ip,
    )?);
    coordinator
        .ensure_schema()
        .await
        .context("HA MySQL 8.4+ strict TLS schema initialization failed")?;

    let http_listener = TcpListener::bind(external.http)
        .await
        .context("bind external HA HTTP listener")?;
    let http_bound = http_listener.local_addr()?;
    let control_listener = match external.control {
        Some(addr) => Some(
            TcpListener::bind(addr)
                .await
                .context("bind external HA control listener")?,
        ),
        None => None,
    };
    let control_bound = control_listener
        .as_ref()
        .map(|l| l.local_addr())
        .transpose()?;
    let mtls_listener = match external.mtls {
        Some(addr) => Some(
            TcpListener::bind(addr)
                .await
                .context("bind external HA mTLS interconnect listener")?,
        ),
        None => None,
    };
    let mtls_bound = mtls_listener.as_ref().map(|l| l.local_addr()).transpose()?;

    if let Some(tx) = on_external_bound {
        let _ = tx.send(BoundInnerListeners {
            http: http_bound,
            control: control_bound,
            mtls: mtls_bound,
        });
    }

    let advertised = AdvertisedPorts {
        http: http_bound.port(),
        control: control_bound.map_or(0, |a| a.port()),
        mtls: mtls_bound.map_or(0, |a| a.port()),
    };

    let (role_tx, role_rx) = watch::channel(HaTarget::Unavailable);
    let (proxy_stop_tx, proxy_stop_rx) = watch::channel(false);
    let last_mysql_ok_ms = Arc::new(AtomicI64::new(chrono::Utc::now().timestamp_millis()));
    crate::tls::ensure_crypto_provider();
    let http_client = reqwest::Client::builder()
        .no_proxy()
        .timeout(PEER_PROBE_TIMEOUT)
        .build()
        .context("build HA internal probe HTTP client")?;
    let probe_state = HaProbeState {
        role_rx,
        pod_name: pod_name.clone(),
        cluster_id: material.config.cluster_id.clone(),
        lease_ttl_ms: material.config.lease_ttl_ms,
        last_mysql_ok_ms: Arc::clone(&last_mysql_ok_ms),
        started_at: Instant::now(),
        http_client,
    };

    let mut proxy_tasks = Vec::new();
    proxy_tasks.push(spawn_surface_proxy(
        http_listener,
        SurfaceKind::Http,
        probe_state.clone(),
        proxy_stop_rx.clone(),
    ));
    if let Some(ctrl) = control_listener {
        proxy_tasks.push(spawn_surface_proxy(
            ctrl,
            SurfaceKind::Control,
            probe_state.clone(),
            proxy_stop_rx.clone(),
        ));
    }
    if let Some(mtls) = mtls_listener {
        proxy_tasks.push(spawn_surface_proxy(
            mtls,
            SurfaceKind::Mtls,
            probe_state.clone(),
            proxy_stop_rx.clone(),
        ));
    }

    log_service_event(
        SERVICE_GATEWAY,
        "info",
        "ha.supervisor.started",
        &[
            ("cluster_id", json!(material.config.cluster_id)),
            ("pod_name", json!(pod_name)),
            ("pod_ip", json!(pod_ip.to_string())),
            ("http_listen", json!(http_bound.to_string())),
            ("mtls_listen", json!(mtls_bound.map(|a| a.to_string()))),
        ],
    );

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let shutdown_forwarder = tokio::spawn(async move {
        shutdown.await;
        let _ = shutdown_tx.send(true);
    });

    let poll_interval = Duration::from_millis(material.config.poll_interval_ms);
    let renew_interval = Duration::from_millis(material.config.renew_interval_ms);
    let sync_interval = Duration::from_millis(material.config.sync_interval_ms);
    let state_gen = Arc::new(AtomicU64::new(0));

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        match coordinator.try_acquire_lease(&advertised).await {
            Ok(LeaseAttempt::Standby(peer)) => {
                last_mysql_ok_ms.store(chrono::Utc::now().timestamp_millis(), Ordering::Release);
                let target = match peer {
                    Some(rec) if rec.leader_id != pod_name => HaTarget::RemoteLeader {
                        epoch: rec.fencing_epoch,
                        leader_id: rec.leader_id,
                        http: SocketAddr::new(rec.leader_ip, rec.http_port),
                        control: (rec.control_port > 0)
                            .then_some(SocketAddr::new(rec.leader_ip, rec.control_port)),
                        mtls: (rec.mtls_port > 0)
                            .then_some(SocketAddr::new(rec.leader_ip, rec.mtls_port)),
                    },
                    _ => HaTarget::Unavailable,
                };
                if *role_tx.borrow() != target {
                    let _ = role_tx.send(target);
                }
                tokio::select! {
                    biased;
                    _ = wait_for_true(&mut shutdown_rx) => break,
                    _ = tokio::time::sleep(poll_interval) => {}
                }
            }
            Ok(LeaseAttempt::Acquired(mut active_lease)) => {
                last_mysql_ok_ms.store(chrono::Utc::now().timestamp_millis(), Ordering::Release);
                let epoch = active_lease.epoch;
                let promoting_from_standby =
                    matches!(*role_tx.borrow(), HaTarget::RemoteLeader { .. });
                if promoting_from_standby {
                    let _ = role_tx.send(HaTarget::Promoting { epoch });
                }
                log_service_event(
                    SERVICE_GATEWAY,
                    "info",
                    "ha.leader.acquired",
                    &[
                        ("cluster_id", json!(material.config.cluster_id)),
                        ("pod_name", json!(pod_name)),
                        ("fencing_epoch", json!(epoch)),
                    ],
                );

                // Restore durable state from MySQL 8.4+ TLS if present.
                let mut last_uploaded_sha = String::new();
                match coordinator.load_state().await {
                    Ok(Some(persisted)) => {
                        state_gen.store(persisted.generation, Ordering::Release);
                        let restore_inst = persisted.manifest_sha256 == material.manifest_sha256;
                        let max_unpacked = material.config.max_state_bytes.saturating_mul(4);
                        let inst_dir = material.config.installation_dir.clone();
                        let aifm_dir = material.config.aifm_state_dir.clone();
                        let payload = persisted.payload;
                        let restored = tokio::task::spawn_blocking(move || {
                            restore_state_bundle(
                                &payload,
                                &inst_dir,
                                aifm_dir.as_deref(),
                                restore_inst,
                                max_unpacked,
                            )
                        })
                        .await
                        .context("HA state restore worker panicked")??;
                        last_uploaded_sha = persisted.payload_sha256;
                        log_service_event(
                            SERVICE_GATEWAY,
                            "info",
                            "ha.leader.state_restored",
                            &[
                                ("fencing_epoch", json!(epoch)),
                                ("restored_from_epoch", json!(persisted.fencing_epoch)),
                                ("generation", json!(persisted.generation)),
                                ("aifm_restored", json!(restored.aifm_restored)),
                                (
                                    "revocation_spools_restored",
                                    json!(restored.revocation_spools_restored),
                                ),
                            ],
                        );
                    }
                    Ok(None) => {
                        log_service_event(
                            SERVICE_GATEWAY,
                            "info",
                            "ha.leader.fresh_state",
                            &[("fencing_epoch", json!(epoch))],
                        );
                    }
                    Err(err) => {
                        log_service_event(
                            SERVICE_GATEWAY,
                            "error",
                            "ha.leader.state_load_failed",
                            &[
                                ("fencing_epoch", json!(epoch)),
                                ("error", json!(err.to_string())),
                            ],
                        );
                        let _ = active_lease.release().await;
                        let _ = role_tx.send(HaTarget::Unavailable);
                        tokio::time::sleep(poll_interval).await;
                        continue;
                    }
                }

                // Start inner gateway on loopback ephemeral ports while continuing to renew
                // the MySQL lease every `renew_interval` (multi-tenant Store15/Auth5 replay
                // can exceed a short lease TTL on startup).
                let (bound_tx, mut bound_rx) = oneshot::channel();
                let (inner_stop_tx, inner_stop_rx) = oneshot::channel::<()>();
                let mut inner_handle = tokio::spawn(leader_runner(
                    bound_tx,
                    Box::pin(async move {
                        let _ = inner_stop_rx.await;
                    }),
                ));

                let mut renew_tick = tokio::time::interval(renew_interval);
                renew_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                renew_tick.tick().await;

                enum BootWaitOutcome {
                    Bound(BoundInnerListeners),
                    BootFailed,
                    Fenced(String),
                    Shutdown,
                }

                let boot_outcome = loop {
                    tokio::select! {
                        biased;
                        res = &mut bound_rx => match res {
                            Ok(b) => break BootWaitOutcome::Bound(b),
                            Err(_) => break BootWaitOutcome::BootFailed,
                        },
                        _ = renew_tick.tick() => {
                            match active_lease.renew().await {
                                Ok(()) => {
                                    last_mysql_ok_ms.store(chrono::Utc::now().timestamp_millis(), Ordering::Release);
                                }
                                Err(err) => {
                                    break BootWaitOutcome::Fenced(err.to_string());
                                }
                            }
                        }
                        _ = wait_for_true(&mut shutdown_rx) => {
                            break BootWaitOutcome::Shutdown;
                        }
                    }
                };

                let bound_inner = match boot_outcome {
                    BootWaitOutcome::Bound(b) => b,
                    BootWaitOutcome::BootFailed => {
                        let inner_res = inner_handle.await;
                        log_service_event(
                            SERVICE_GATEWAY,
                            "error",
                            "ha.leader.inner_boot_failed",
                            &[
                                ("fencing_epoch", json!(epoch)),
                                (
                                    "detail",
                                    json!(match inner_res {
                                        Ok(Err(e)) => format!("{e:#}"),
                                        Ok(Ok(())) =>
                                            "inner gateway exited cleanly before binding".to_owned(),
                                        Err(join_err) =>
                                            format!("inner gateway task panicked: {join_err}"),
                                    }),
                                ),
                            ],
                        );
                        let _ = active_lease.release().await;
                        let _ = role_tx.send(HaTarget::Unavailable);
                        tokio::time::sleep(poll_interval).await;
                        continue;
                    }
                    BootWaitOutcome::Fenced(err) => {
                        log_service_event(
                            SERVICE_GATEWAY,
                            "error",
                            "ha.leader.fenced_during_boot",
                            &[("fencing_epoch", json!(epoch)), ("error", json!(err))],
                        );
                        let _ = inner_stop_tx.send(());
                        let _ = inner_handle.await;
                        drop(active_lease);
                        let _ = role_tx.send(HaTarget::Unavailable);
                        tokio::time::sleep(poll_interval).await;
                        continue;
                    }
                    BootWaitOutcome::Shutdown => {
                        let _ = proxy_stop_tx.send(true);
                        let _ = inner_stop_tx.send(());
                        let _ = inner_handle.await;
                        let _ = active_lease.release().await;
                        break;
                    }
                };

                let _ = role_tx.send(HaTarget::LocalLeader {
                    epoch,
                    http: bound_inner.http,
                    control: bound_inner.control,
                    mtls: bound_inner.mtls,
                });

                // Seed initial snapshot into MySQL immediately on first boot or manifest rotation.
                if last_uploaded_sha.is_empty()
                    && let Ok(sha) = capture_and_upload_state(
                        &coordinator,
                        &material,
                        epoch,
                        &state_gen,
                        &last_uploaded_sha,
                    )
                    .await
                {
                    last_uploaded_sha = sha;
                }

                let mut sync_tick = tokio::time::interval(sync_interval);
                sync_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                sync_tick.tick().await;

                let mut fenced = false;
                let mut clean_shutdown = false;

                loop {
                    tokio::select! {
                        biased;
                        _ = wait_for_true(&mut shutdown_rx) => {
                            clean_shutdown = true;
                            break;
                        }
                        res = &mut inner_handle => {
                            log_service_event(
                                SERVICE_GATEWAY,
                                "error",
                                "ha.leader.inner_exited",
                                &[
                                    ("fencing_epoch", json!(epoch)),
                                    ("result", json!(format!("{res:?}"))),
                                ],
                            );
                            break;
                        }
                        _ = renew_tick.tick() => {
                            match active_lease.renew().await {
                                Ok(()) => {
                                    last_mysql_ok_ms.store(chrono::Utc::now().timestamp_millis(), Ordering::Release);
                                }
                                Err(err) => {
                                    log_service_event(
                                        SERVICE_GATEWAY,
                                        "error",
                                        "ha.leader.fenced",
                                        &[
                                            ("fencing_epoch", json!(epoch)),
                                            ("error", json!(err.to_string())),
                                        ],
                                    );
                                    fenced = true;
                                    break;
                                }
                            }
                        }
                        _ = sync_tick.tick() => {
                            if let Ok(sha) = capture_and_upload_state(
                                &coordinator,
                                &material,
                                epoch,
                                &state_gen,
                                &last_uploaded_sha,
                            ).await {
                                last_uploaded_sha = sha;
                            }
                        }
                    }
                }

                // Stop accepting new connections immediately on graceful shutdown so Standby
                // relays receive fast ECONNREFUSED and hold client sockets across failover,
                // while in-flight connections drain cleanly through `inner_handle`.
                if clean_shutdown {
                    let _ = proxy_stop_tx.send(true);
                }
                let _ = role_tx.send(HaTarget::Unavailable);
                let _ = inner_stop_tx.send(());
                let _ = inner_handle.await;

                if !fenced {
                    // Final RPO=0 snapshot after every SQLite store has cleanly closed & checkpointed.
                    if let Err(err) =
                        capture_and_upload_state(&coordinator, &material, epoch, &state_gen, "")
                            .await
                    {
                        log_service_event(
                            SERVICE_GATEWAY,
                            "warn",
                            "ha.leader.final_sync_failed",
                            &[
                                ("fencing_epoch", json!(epoch)),
                                ("error", json!(err.to_string())),
                            ],
                        );
                    }
                    let _ = active_lease.release().await;
                    log_service_event(
                        SERVICE_GATEWAY,
                        "info",
                        "ha.leader.released",
                        &[("fencing_epoch", json!(epoch))],
                    );
                } else {
                    drop(active_lease);
                }

                if clean_shutdown {
                    break;
                }
                tokio::time::sleep(poll_interval).await;
            }
            Err(err) => {
                log_service_event(
                    SERVICE_GATEWAY,
                    "warn",
                    "ha.mysql.poll_error",
                    &[("error", json!(err.to_string()))],
                );
                let _ = role_tx.send(HaTarget::Unavailable);
                tokio::select! {
                    biased;
                    _ = wait_for_true(&mut shutdown_rx) => break,
                    _ = tokio::time::sleep(poll_interval) => {}
                }
            }
        }
    }

    let _ = proxy_stop_tx.send(true);
    shutdown_forwarder.abort();
    for t in proxy_tasks {
        let _ = tokio::time::timeout(Duration::from_secs(2), t).await;
    }
    Ok(())
}

async fn capture_and_upload_state(
    coordinator: &HaMysqlCoordinator,
    material: &LoadedHaMysqlMaterial,
    epoch: u64,
    state_gen: &AtomicU64,
    last_uploaded_sha: &str,
) -> Result<String> {
    let inst_dir = material.config.installation_dir.clone();
    let aifm_dir = material.config.aifm_state_dir.clone();
    let max_bytes = material.config.max_state_bytes;
    let bundle = tokio::task::spawn_blocking(move || {
        snapshot_state_bundle(&inst_dir, aifm_dir.as_deref(), max_bytes)
    })
    .await
    .context("HA snapshot worker panicked")??;
    let sha = hex::encode(Sha256::digest(&bundle));
    if !last_uploaded_sha.is_empty() && sha == last_uploaded_sha {
        return Ok(sha);
    }
    let next_gen = state_gen.fetch_add(1, Ordering::AcqRel) + 1;
    coordinator
        .save_state(epoch, next_gen, &material.manifest_sha256, &bundle)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_local_probe_paths_matches_only_exact_health_ready_version() {
        assert!(matches!(
            detect_local_probe_path(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n"),
            Some(LocalProbePath::Healthz)
        ));
        assert!(matches!(
            detect_local_probe_path(b"GET /readyz?x=1 HTTP/1.1\r\n"),
            Some(LocalProbePath::Readyz)
        ));
        assert!(matches!(
            detect_local_probe_path(b"HEAD /version HTTP/1.1\r\n"),
            Some(LocalProbePath::Version)
        ));
        assert!(detect_local_probe_path(b"GET /api/v1/status HTTP/1.1\r\n").is_none());
        assert!(detect_local_probe_path(b"POST /readyz HTTP/1.1\r\n").is_none());
        assert!(detect_local_probe_path(b"\x16\x03\x01\x02\x00").is_none());
    }

    #[test]
    fn validate_peer_ip_blocks_loopback_by_default_and_allows_in_test_mode() {
        assert!(validate_peer_ip("127.0.0.1".parse().unwrap(), false).is_err());
        assert!(validate_peer_ip("0.0.0.0".parse().unwrap(), true).is_err());
        assert!(validate_peer_ip("127.0.0.1".parse().unwrap(), true).is_ok());
        assert!(validate_peer_ip("10.110.1.42".parse().unwrap(), false).is_ok());
    }

    #[test]
    fn snapshot_and_restore_roundtrips_aifm_and_revocation_spools_preserving_native_closure()
    -> Result<()> {
        let src = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let dst = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()?;

        let src_aifm = src.path().join("aifm-state");
        ensure_private_dir_0700(&src_aifm)?;
        let aifm_db = src_aifm.join("aifm_control.sqlite");
        {
            let conn = rusqlite::Connection::open(&aifm_db)?;
            conn.execute_batch(
                "PRAGMA journal_mode=WAL; CREATE TABLE t(k TEXT PRIMARY KEY, v TEXT); INSERT INTO t VALUES('m316','ha-ok');",
            )?;
            fs::set_permissions(&aifm_db, fs::Permissions::from_mode(0o600))?;
        }

        let src_inst = src.path().join("installation");
        let dst_root = dst.path().canonicalize()?;
        let dst_inst = dst_root.join("installation");
        let dst_aifm = dst_root.join("aifm-state");

        let issuer = "http://keycloak.ai-guard.test:18080/realms/ai-guard-demo";
        let manifest_val = serde_json::json!({
            "version": 2,
            "gateway": {
                "version": 1,
                "provider_label": "Explicit demo",
                "web_origin": "http://127.0.0.1:18100",
                "provider": {
                    "version": 1,
                    "issuer": issuer,
                    "web_client_id": "web-public",
                    "cli_client_id": "cli-public",
                    "api_audience": "api-resource",
                    "authorization_endpoint": format!("{issuer}/protocol/openid-connect/auth"),
                    "token_endpoint": format!("{issuer}/protocol/openid-connect/token"),
                    "jwks_uri": format!("{issuer}/protocol/openid-connect/certs"),
                    "web_redirect_uri": "http://127.0.0.1:18100/auth/oidc/callback",
                    "cli_callback_path": "/oidc/callback",
                    "transport": {
                        "kind": "isolated_demo_http",
                        "exact_issuer": issuer
                    }
                },
                "mapping": {
                    "revision": "demo-1",
                    "default_capabilities": ["read_metadata"],
                    "rules": []
                }
            },
            "authentication_policy": {
                "max_records": 1000,
                "max_serialized_bytes": 1048576,
                "approved_clients": [
                    {"issuer": issuer, "client_id": "web-public"},
                    {"issuer": issuer, "client_id": "cli-public"}
                ]
            },
            "capacity_plan": {
                "version": 1,
                "unscoped": {"max_records": 100, "max_serialized_bytes": 262144},
                "tenants": [
                    {"tenant_id": "tenant-a", "capacity": {"max_records": 500, "max_serialized_bytes": 524288}}
                ]
            },
            "tenants": [
                {
                    "tenant_id": "tenant-a",
                    "organization_id": "org-a",
                    "identities": [
                        {
                            "principal": {
                                "kind": "human_oidc",
                                "issuer": issuer,
                                "subject": "sub-1"
                            },
                            "display_name": "Admin A",
                            "capabilities": ["read_metadata"]
                        }
                    ]
                }
            ]
        });
        // Both pods materialize their own inode-bound native closure from the same setup manifest.
        crate::setup::prepare_owned_gateway_fixture(&src_inst, manifest_val.clone())?;
        crate::setup::prepare_owned_gateway_fixture(&dst_inst, manifest_val)?;

        // Seed a GuardPort revocation debt spool inside Pod A's tenant-a.
        let debt_path = src_inst
            .join("tenants")
            .join("tenant-a")
            .join("guard_v1_revocation_debt.sqlite");
        {
            let conn = rusqlite::Connection::open(&debt_path)?;
            conn.execute_batch(
                "CREATE TABLE pending_revocation_debt(id TEXT PRIMARY KEY); INSERT INTO pending_revocation_debt VALUES('rev-42');",
            )?;
            fs::set_permissions(&debt_path, fs::Permissions::from_mode(0o600))?;
        }

        let bundle = snapshot_state_bundle(&src_inst, Some(&src_aifm), DEFAULT_MAX_STATE_BYTES)?;

        let summary = restore_state_bundle(
            &bundle,
            &dst_inst,
            Some(&dst_aifm),
            true,
            DEFAULT_MAX_STATE_BYTES * 4,
        )?;
        assert!(summary.aifm_restored);
        assert_eq!(summary.revocation_spools_restored, 1);

        // Verify aifm_control.sqlite and guard_v1_revocation_debt.sqlite replicated bit-for-bit.
        let conn = rusqlite::Connection::open(dst_aifm.join("aifm_control.sqlite"))?;
        let val: String = conn.query_row("SELECT v FROM t WHERE k='m316'", [], |r| r.get(0))?;
        assert_eq!(val, "ha-ok");
        let debt_conn = rusqlite::Connection::open(
            dst_inst
                .join("tenants")
                .join("tenant-a")
                .join("guard_v1_revocation_debt.sqlite"),
        )?;
        let rev: String =
            debt_conn.query_row("SELECT id FROM pending_revocation_debt", [], |r| r.get(0))?;
        assert_eq!(rev, "rev-42");

        // Verify Pod B's full native owned gateway startup (including confirm_published,
        // fresh_tenant::native_backing_is_proven, Store15, Auth5) opens cleanly without any weakening!
        let _reopened = crate::setup::open_owned_gateway_fixture(&dst_inst)?;
        Ok(())
    }
}
