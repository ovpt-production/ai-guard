//! The real V1 owned-sources gateway process (`--human-source-mode owned_sources`)
//! on prepared MySQL 8.4 targets: startup refusals, incarnation durability, audit
//! append/batch/workload replay across restarts, projection recovery, mixed
//! SQLite+MySQL unions, and the control guard of the append.
#[path = "gateway/outage.rs"]
mod outage;

use super::super::SECRET;
use super::*;
use agentsandbox::{
    audit::{AuditCapacityFailureV1, DEFAULT_GATEWAY_AUDIT_MAX_EVENTS_ARG},
    control::QuotaPolicyV1,
    human_authority::{
        HumanAuthorityClosureV1, HumanAuthorityConfigurationV1, HumanAuthorityMarkerReceiptV1,
        HumanConfigurationFileKindV1, HumanConfigurationFileV1, HumanMysqlSourceDescriptorV1,
        HumanSourceDescriptorV1, HumanStorageProfileV1, HumanTenantPublicPoliciesV1,
        MysqlSourceBindingV1, ResolvedHumanControlPublicV1, public_control_digest_v1,
        startup::observe_human_storage_binding,
    },
    identity::HumanIdentityV1,
    model::Event as ModelEvent,
    mysql_storage::{
        MysqlEndpoint, MysqlOwnedPreparationRequest, MysqlProbeError,
        audit::{BatchConflict, ControlCollision, ControlGuardRefused, with_control_guard},
        probe, publish_owned_fresh_source,
    },
    operations::{InitialOwnedOperator, initialize_fresh_owned_sqlite},
    policy::Policy,
    redaction::Redactor,
    workload::{
        WorkloadBindingIssueV1, WorkloadBindingReceiptV1, WorkloadBindingRevocationV1,
        WorkloadSubjectV1,
    },
};
use reqwest::{Client, StatusCode};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, ChildStderr, ChildStdout},
    time::timeout,
};

const DEADLINE: Duration = Duration::from_secs(45);
const PROJECTION_SQL_DEADLINE: Duration = Duration::from_secs(8);
const RUNNER_A: &str = "a-runner-a-runner-a-runner-a-runner-a-runner-a-runner-a-runner-a-runner-";

fn owned_max_events() -> Result<u64> {
    Ok(DEFAULT_GATEWAY_AUDIT_MAX_EVENTS_ARG.parse()?)
}

fn private_write(path: &Path, bytes: &[u8]) -> Result<()> {
    std::fs::write(path, bytes)?;
    std::fs::set_permissions(path, Permissions::from_mode(0o600))?;
    Ok(())
}

fn optional_material(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).map(PathBuf::from)
}

fn owned_lock_name(server: Uuid, schema: &str) -> String {
    let mut scope = b"ai-guard:owned-mysql-source:v1\0".to_vec();
    scope.extend_from_slice(server.as_bytes());
    scope.extend_from_slice(schema.as_bytes());
    hex::encode(Sha256::digest(scope))
}

async fn wait_owned_lock_released(conn: &mut Conn, server: Uuid, schema: &str) -> Result<()> {
    let lock = owned_lock_name(server, schema);
    let started = std::time::Instant::now();
    loop {
        let holder: Option<u64> = conn
            .exec_first::<Option<u64>, _, _>("SELECT IS_USED_LOCK(?)", (&lock,))
            .await?
            .flatten();
        if holder.is_none() {
            return Ok(());
        }
        ensure!(
            started.elapsed() < Duration::from_secs(10),
            "owned MySQL source lock outlived gateway/store shutdown"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn fresh_gateway_schema(fixture: &FixtureFiles) -> Result<Conn> {
    let mut conn = fixture.maintenance().await?;
    let session = conn
        .query_first::<(String, String), _>("SELECT DATABASE(), CURRENT_USER()")
        .await
        .map_err(|_| anyhow::anyhow!("cannot verify QA maintenance identity"))?
        .context("missing QA maintenance session")?;
    ensure!(
        session.0 == fixture.target.database
            && session.1.rsplit_once('@').map(|(user, _)| user)
                == Some(fixture.target.maintenance_username.as_str()),
        "QA maintenance session uses a different database or account"
    );
    require_fresh(&mut conn).await?;
    let tables = conn
        .query_first::<u64, _>(
            "SELECT COUNT(*) FROM information_schema.TABLES \
             WHERE BINARY TABLE_SCHEMA = BINARY DATABASE()",
        )
        .await
        .map_err(|_| anyhow::anyhow!("cannot verify the QA base schema"))?;
    ensure!(
        tables == Some(10),
        "QA requires only the prepared base schema"
    );
    Ok(conn)
}

async fn fresh_gateway_pair(a: &FixtureFiles, b: &FixtureFiles) -> Result<(Conn, Conn)> {
    let pair = fresh_isolated_gateway_pair(a, b).await?;
    require_read_only_witness(b).await?;
    Ok(pair)
}

async fn fresh_isolated_gateway_pair(a: &FixtureFiles, b: &FixtureFiles) -> Result<(Conn, Conn)> {
    ensure!(
        a.target.port == b.target.port
            && a.client_identity.is_some() == b.client_identity.is_some()
            && a.target.namespace != b.target.namespace
            && a.target.username != b.target.username
            && a.target.maintenance_username != b.target.maintenance_username,
        "QA requires two distinct schemas and account pairs on the same local MySQL profile"
    );
    let mut passwords = std::collections::BTreeSet::new();
    for fixture in [a, b] {
        for file in [&fixture.reader_password, &fixture.maintenance_password] {
            ensure!(
                passwords.insert(fixture.credentials(file)?.password),
                "QA requires four distinct SQL account passwords"
            );
        }
    }
    let conn_a = fresh_gateway_schema(a).await?;
    let conn_b = fresh_gateway_schema(b).await?;
    for (source, peer) in [(a, b), (b, a)] {
        for (account, password) in [
            (&source.target.username, &source.reader_password),
            (
                &source.target.maintenance_username,
                &source.maintenance_password,
            ),
        ] {
            probe(
                source.target.endpoint(account),
                source.credentials(password)?,
            )
            .await?;
            let cross = MysqlEndpoint {
                database: &peer.target.database,
                ..source.target.endpoint(account)
            };
            ensure!(
                matches!(
                    probe(cross, source.credentials(password)?).await,
                    Err(MysqlProbeError::ServerRefused(1044))
                ),
                "QA requires an explicit database privilege refusal for the peer schema"
            );
        }
    }
    Ok((conn_a, conn_b))
}

async fn require_read_only_witness(fixture: &FixtureFiles) -> Result<()> {
    let mut conn = maintenance_connection(
        fixture.target.endpoint(&fixture.target.username),
        fixture.credentials(&fixture.reader_password)?,
    )
    .await?;
    let result = conn
        .query_drop("EXPLAIN UPDATE ai_guard_audit_state SET head_seq=head_seq WHERE singleton=1")
        .await;
    ensure!(
        matches!(result, Err(mysql_async::Error::Server(error)) if matches!(error.code, 1142 | 1143)),
        "the QA witness service account must refuse audit updates"
    );
    Ok(())
}

/// Audit, identity and workload genesis on a fresh legacy target (kept for
/// Store-level legacy tests below).
async fn prepare_gateway_target(
    conn: &mut Conn,
    fixture: &FixtureFiles,
    tenant: &str,
    credential_digest: &[u8; 32],
) -> Result<AuditHead> {
    let initial = fixture.initialize(tenant).await?;
    let (_, identity_head) =
        prepare_identity(conn, fixture.target.namespace, &initial, credential_digest).await?;
    super::super::workload::prepare_capability(
        conn,
        tenant,
        fixture.target.namespace,
        (identity_head.seq, &identity_head.hash),
    )
    .await
}

async fn fresh_owned_gateway_schema(fixture: &FixtureFiles) -> Result<(Conn, Uuid)> {
    let mut conn = fixture.maintenance().await?;
    let session = conn
        .query_first::<(String, String), _>("SELECT DATABASE(), CURRENT_USER()")
        .await
        .map_err(|_| anyhow::anyhow!("cannot verify owned QA maintenance identity"))?
        .context("missing owned QA maintenance session")?;
    ensure!(
        session.0 == fixture.target.database
            && session.1.rsplit_once('@').map(|(user, _)| user)
                == Some(fixture.target.maintenance_username.as_str()),
        "owned QA maintenance session uses a different database or account"
    );
    let tables = conn
        .query_first::<u64, _>(
            "SELECT COUNT(*) FROM information_schema.TABLES \
             WHERE BINARY TABLE_SCHEMA = BINARY DATABASE()",
        )
        .await
        .map_err(|_| anyhow::anyhow!("cannot verify the empty owned QA schema"))?;
    ensure!(
        tables == Some(0),
        "owned QA requires an empty schema before publish_owned_fresh_source (found {:?} tables)",
        tables
    );
    let server: String = conn
        .query_first("SELECT @@GLOBAL.server_uuid")
        .await?
        .context("missing server UUID in owned QA fixture")?;
    Ok((conn, Uuid::parse_str(&server)?))
}

async fn fresh_owned_gateway_pair(
    a: &FixtureFiles,
    b: &FixtureFiles,
) -> Result<((Conn, Uuid), (Conn, Uuid))> {
    ensure!(
        a.target.port == b.target.port
            && a.client_identity.is_some() == b.client_identity.is_some()
            && a.target.namespace != b.target.namespace
            && a.target.username != b.target.username
            && a.target.maintenance_username != b.target.maintenance_username,
        "owned QA requires two distinct schemas and account pairs on the same local MySQL profile"
    );
    let mut passwords = std::collections::BTreeSet::new();
    for fixture in [a, b] {
        for file in [&fixture.reader_password, &fixture.maintenance_password] {
            ensure!(
                passwords.insert(fixture.credentials(file)?.password),
                "owned QA requires four distinct SQL account passwords"
            );
        }
    }
    let pair_a = fresh_owned_gateway_schema(a).await?;
    let pair_b = fresh_owned_gateway_schema(b).await?;
    for (source, peer) in [(a, b), (b, a)] {
        probe(
            source.target.endpoint(&source.target.username),
            source.credentials(&source.reader_password)?,
        )
        .await?;
        let cross = MysqlEndpoint {
            database: &peer.target.database,
            ..source.target.endpoint(&source.target.username)
        };
        ensure!(
            matches!(
                probe(cross, source.credentials(&source.reader_password)?).await,
                Err(MysqlProbeError::ServerRefused(1044))
            ),
            "owned QA requires an explicit database privilege refusal for the peer runtime account"
        );
    }
    Ok((pair_a, pair_b))
}

#[derive(Clone)]
struct OwnedTarget {
    tenant_id: String,
    schema_version: u16,
    server_uuid: Uuid,
    operation_id: Uuid,
    installation_id: Uuid,
    source_id: Uuid,
    anchor_hash: String,
    port_override: Option<u16>,
}

impl OwnedTarget {
    fn request<'a>(&'a self, fixture: &FixtureFiles) -> MysqlOwnedPreparationRequest<'a> {
        MysqlOwnedPreparationRequest {
            tenant_id: &self.tenant_id,
            namespace_id: fixture.target.namespace,
            schema_version: self.schema_version,
            server_uuid: self.server_uuid,
            operation_id: self.operation_id,
            installation_id: self.installation_id,
            source_id: self.source_id,
        }
    }

    async fn publish(
        conn: &mut Conn,
        fixture: &FixtureFiles,
        tenant_id: &str,
        server_uuid: Uuid,
        installation_id: Uuid,
    ) -> Result<Self> {
        let schema_version = if fixture.client_identity.is_some() {
            15
        } else {
            14
        };
        let mut target = Self {
            tenant_id: tenant_id.to_owned(),
            schema_version,
            server_uuid,
            operation_id: Uuid::new_v4(),
            installation_id,
            source_id: Uuid::new_v4(),
            anchor_hash: String::new(),
            port_override: None,
        };
        let published = publish_owned_fresh_source(
            fixture
                .target
                .endpoint(&fixture.target.maintenance_username),
            fixture.credentials(&fixture.maintenance_password)?,
            target.request(fixture),
        )
        .await?;
        ensure!(
            published.head_seq == 5,
            "fresh owned MySQL source must end at seq 5 (got {})",
            published.head_seq
        );
        let anchor_hash = {
            let store = target.runtime_store(fixture)?;
            store.verify_control_projections().await?;
            store.owned_authority_state().await?.anchor_hash
        };
        wait_owned_lock_released(conn, server_uuid, &fixture.target.database).await?;
        target.anchor_hash = anchor_hash;
        Ok(target)
    }

    fn effective_port(&self, fixture: &FixtureFiles) -> u16 {
        self.port_override.unwrap_or(fixture.target.port)
    }

    fn runtime_store(&self, fixture: &FixtureFiles) -> Result<MysqlAuditStore> {
        let mut endpoint = fixture.target.endpoint(&fixture.target.username);
        endpoint.port = self.effective_port(fixture);
        let creds = fixture.credentials(&fixture.reader_password)?;
        let redactor = Redactor::new(vec![SECRET.into(), creds.password.to_owned()]);
        MysqlAuditStore::new(
            endpoint,
            creds,
            &self.tenant_id,
            fixture.target.namespace,
            redactor,
            i64::try_from(owned_max_events()?)?,
        )?
        .with_owned_source(self.request(fixture))
    }

    async fn open_verified_runtime_store(&self, fixture: &FixtureFiles) -> Result<MysqlAuditStore> {
        let store = self.runtime_store(fixture)?;
        store.verify_control_projections().await?;
        Ok(store)
    }

    fn registry_entry(&self, fixture: &FixtureFiles) -> Result<Value> {
        let mut entry = registry_entry(fixture, &self.tenant_id)?;
        if let Some(obj) = entry.as_object_mut() {
            obj.remove("runner_token_file");
            obj.remove("viewer_token_file");
        }
        entry["storage"]["port"] = json!(self.effective_port(fixture));
        entry["storage"]["owned_source"] = json!({
            "schema_version": self.schema_version,
            "server_uuid": self.server_uuid,
            "operation_id": self.operation_id,
            "installation_id": self.installation_id,
            "source_id": self.source_id,
        });
        Ok(entry)
    }

    fn descriptor(&self, fixture: &FixtureFiles) -> HumanMysqlSourceDescriptorV1 {
        HumanMysqlSourceDescriptorV1 {
            source_id: self.source_id,
            installation_id: self.installation_id,
            durable_namespace_id: fixture.target.namespace,
            tenant_id: self.tenant_id.clone(),
            storage_binding: MysqlSourceBindingV1 {
                server_uuid: self.server_uuid,
                schema: fixture.target.database.clone(),
                host: fixture.target.host.clone(),
                port: self.effective_port(fixture),
            },
            required_format: u32::from(self.schema_version),
            authority_marker_receipt: HumanAuthorityMarkerReceiptV1 {
                seq: 2,
                hash: self.anchor_hash.clone(),
            },
        }
    }
}

struct OwnedRegistry {
    root: PathBuf,
    closure_dir: PathBuf,
    _scratch: tempfile::TempDir,
}

impl OwnedRegistry {
    fn new() -> Result<Self> {
        let scratch = tempfile::Builder::new()
            .prefix("mysql-owned-gw-")
            .permissions(Permissions::from_mode(0o700))
            .tempdir()?;
        let root = scratch.path().canonicalize()?;
        let closure_dir = root.join("closure");
        std::fs::create_dir(&closure_dir)?;
        std::fs::set_permissions(&closure_dir, Permissions::from_mode(0o700))?;
        private_write(
            &root.join("policy.json"),
            &serde_json::to_vec(&Policy::default())?,
        )?;
        Ok(Self {
            root,
            closure_dir,
            _scratch: scratch,
        })
    }

    fn tenants_path(&self) -> PathBuf {
        self.root.join("tenants.json")
    }

    fn manifest_path(&self) -> PathBuf {
        self.closure_dir.join("manifest.json")
    }

    fn write_owned(
        &self,
        installation_id: Uuid,
        entries: &[Value],
        sqlite_sources: Vec<HumanSourceDescriptorV1>,
        mysql_sources: Vec<HumanMysqlSourceDescriptorV1>,
    ) -> Result<()> {
        let tenants_path = self.tenants_path();
        private_write(
            &tenants_path,
            &serde_json::to_vec(&json!({"version": 1, "tenants": entries}))?,
        )?;
        let default_quota = QuotaPolicyV1::default();
        let tenant_ids: Vec<String> = entries
            .iter()
            .map(|entry| {
                entry["tenant_id"]
                    .as_str()
                    .context("tenant_id missing from owned registry entry")
                    .map(str::to_owned)
            })
            .collect::<Result<_>>()?;
        let policies = tenant_ids
            .iter()
            .map(|tenant_id| HumanTenantPublicPoliciesV1 {
                tenant_id: tenant_id.as_str(),
                worker_quota: &default_quota,
                audit_capacity_policy: None,
                workload_audit_policy: None,
                relay_retention_policy: None,
                source16_egress_limits: None,
                held_create_policy: None,
                session_reservation_policy: None,
                session_recovery_policy: None,
                session_control_recovery_policy: None,
            });
        let resolved =
            ResolvedHumanControlPublicV1::resolve(1, owned_max_events()?, policies, None)?;
        let configuration = HumanAuthorityConfigurationV1 {
            control_config_revision: 1,
            public_config_digest: public_control_digest_v1(&resolved)?,
            oidc: None,
            files: vec![HumanConfigurationFileV1 {
                kind: HumanConfigurationFileKindV1::ControlConfiguration,
                storage_binding: observe_human_storage_binding(&tenants_path)?,
            }],
        };
        let mut sqlite_sources = sqlite_sources;
        sqlite_sources.sort_by_key(|source| source.source_id);
        let mut mysql_sources = mysql_sources;
        mysql_sources.sort_by_key(|source| source.source_id);
        let mut closure = HumanAuthorityClosureV1 {
            version: 1,
            installation_id,
            closure_id: Uuid::new_v4(),
            closure_revision: 1,
            closure_digest: String::new(),
            sources: sqlite_sources,
            configuration,
            supported_storage_profile: HumanStorageProfileV1::LocalPosixFlockV1,
            mysql_sources,
        };
        closure.closure_digest = closure.compute_digest()?;
        private_write(&self.manifest_path(), &serde_json::to_vec(&closure)?)?;
        Ok(())
    }

    fn command(&self) -> Command {
        self.command_for(Path::new(env!("CARGO_BIN_EXE_agentsandbox")))
    }

    fn command_for(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        command
            .env_clear()
            .env("TMPDIR", &self.root)
            .current_dir(&self.root)
            .args([
                "gateway",
                "--listen",
                "127.0.0.1:0",
                "--human-source-mode",
                "owned_sources",
                "--tenants-file",
            ])
            .arg(self.tenants_path())
            .arg("--human-sources-manifest")
            .arg(self.manifest_path())
            .args(["--human-control-config-revision", "1"])
            .arg("--policy")
            .arg(self.root.join("policy.json"))
            .args(["--max-events", DEFAULT_GATEWAY_AUDIT_MAX_EVENTS_ARG])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        command
    }
}

struct Gateway {
    child: Child,
    _stdout: BufReader<ChildStdout>,
    _stderr: BufReader<ChildStderr>,
    address: std::net::SocketAddr,
}

impl Gateway {
    async fn start(registry: &OwnedRegistry) -> Result<Self> {
        Self::start_command(registry.command()).await
    }

    async fn start_command(mut command: Command) -> Result<Self> {
        let mut child = command.spawn()?;
        let mut stdout = BufReader::new(child.stdout.take().context("stdout missing")?);
        let mut stderr = BufReader::new(child.stderr.take().context("stderr missing")?);
        let mut line = String::new();
        let address: std::net::SocketAddr = timeout(DEADLINE, async {
            loop {
                line.clear();
                let read = stdout.read_line(&mut line).await?;
                if read == 0 {
                    use tokio::io::AsyncReadExt;
                    let mut err_buf = Vec::new();
                    let _ = (&mut stderr).take(8_192).read_to_end(&mut err_buf).await;
                    anyhow::bail!(
                        "gateway exited before reporting service.started: {}",
                        String::from_utf8_lossy(&err_buf).trim()
                    );
                }
                if let Ok(obj) = serde_json::from_str::<Value>(&line)
                    && obj.get("message").and_then(Value::as_str) == Some("service.started")
                {
                    let listen = obj
                        .get("listen")
                        .and_then(Value::as_str)
                        .context("service.started missing listen field")?;
                    return Ok(listen.parse()?);
                }
            }
        })
        .await
        .context("gateway startup timed out")??;
        Ok(Self {
            child,
            _stdout: stdout,
            _stderr: stderr,
            address,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }

    async fn stop(mut self) -> Result<()> {
        let pid = i32::try_from(self.child.id().context("no PID")?)?;
        // SAFETY: this handle owns the child.
        ensure!(
            unsafe { libc::kill(pid, libc::SIGTERM) } == 0,
            "kill failed"
        );
        let status = timeout(DEADLINE, self.child.wait()).await??;
        ensure!(status.success(), "gateway did not exit cleanly: {status}");
        Ok(())
    }
}

/// The gateway must exit non-zero without ever reporting readiness, and its
/// diagnostics must not echo any secret.
async fn assert_startup_refused(
    registry: &OwnedRegistry,
    secrets: &[&str],
    label: &str,
    expected_reason: Option<&str>,
) -> Result<()> {
    let mut child = registry.command().spawn()?;
    let stdout = child.stdout.take().context("stdout missing")?;
    let stderr = child.stderr.take().context("stderr missing")?;
    let mut out_bytes = Vec::new();
    let mut err_bytes = Vec::new();
    let status = timeout(DEADLINE, async {
        use tokio::io::AsyncReadExt;
        let mut bounded_out = stdout.take(16_384);
        let mut bounded_err = stderr.take(16_384);
        let read_out = bounded_out.read_to_end(&mut out_bytes);
        let read_err = bounded_err.read_to_end(&mut err_bytes);
        let (status, _, _) = tokio::join!(child.wait(), read_out, read_err);
        status
    })
    .await
    .with_context(|| format!("{label}: the gateway neither exited nor served"))??;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out_bytes),
        String::from_utf8_lossy(&err_bytes)
    );
    ensure!(!status.success(), "{label}: the gateway started");
    ensure!(
        !combined.contains("service.started") && !combined.contains("Gateway "),
        "{label}: readiness reported"
    );
    if let Some(reason) = expected_reason {
        ensure!(
            combined.contains(reason),
            "{label}: expected startup refusal `{reason}` missing in `{}`",
            combined.trim()
        );
    }
    for secret in secrets {
        ensure!(
            !combined.contains(secret),
            "{label}: a secret reached stdout/stderr"
        );
    }
    Ok(())
}

async fn batch_snapshot(conn: &mut Conn) -> Result<AuditSnapshot> {
    audit_snapshot(conn)
        .await
        .map_err(|_| anyhow::anyhow!("batch QA audit snapshot unavailable"))
}

async fn head_event_kind(conn: &mut Conn) -> Result<(i64, String)> {
    conn.query_first::<(i64, String), _>(
        "SELECT seq, JSON_UNQUOTE(JSON_EXTRACT(CONVERT(payload USING utf8mb4), '$.kind')) \
         FROM ai_guard_audit_event ORDER BY seq DESC LIMIT 1",
    )
    .await?
    .context("empty owned audit chain")
}

async fn assert_legacy_route_closed(http: &Client, gateway: &Gateway, path: &str) -> Result<()> {
    let bearer = "t".repeat(48);
    let response = http
        .get(gateway.url(path))
        .bearer_auth(&bearer)
        .send()
        .await?;
    ensure!(
        response.status() == StatusCode::SERVICE_UNAVAILABLE,
        "owned gateway must close legacy route {path} with 503 (got {})",
        response.status()
    );
    let body: Value = response.json().await?;
    ensure!(
        body["error"]["code"] == "identity_unavailable",
        "owned gateway closed route {path} must emit identity_unavailable (got {body})"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires a fresh empty private MySQL 8.4 QA schema and a built gateway"]
async fn gateway_refuses_wrong_mysql_material_and_writes_no_business_row() -> Result<()> {
    let fixture = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let (mut conn, server_uuid) = fresh_owned_gateway_schema(&fixture).await?;
    let installation_id = Uuid::new_v4();
    let target = OwnedTarget::publish(
        &mut conn,
        &fixture,
        "tenant-a",
        server_uuid,
        installation_id,
    )
    .await?;
    let before = audit_snapshot(&mut conn).await?;
    let registry = OwnedRegistry::new()?;
    let good = target.registry_entry(&fixture)?;
    let good_descriptor = target.descriptor(&fixture);
    let wrong_secret = "wrong-password-fixture";

    let mut cases: Vec<(&str, Value, HumanMysqlSourceDescriptorV1)> = Vec::new();
    let mut wrong_password = good.clone();
    private_write(
        &registry.root.join("wrong.password"),
        wrong_secret.as_bytes(),
    )?;
    wrong_password["storage"]["password_file"] = json!(registry.root.join("wrong.password"));
    cases.push(("wrong password", wrong_password, good_descriptor.clone()));

    let mut wrong_name = good.clone();
    wrong_name["storage"]["host"] = json!("127.0.0.1");
    let mut wrong_name_desc = good_descriptor.clone();
    wrong_name_desc.storage_binding.host = "127.0.0.1".into();
    cases.push(("wrong server name", wrong_name, wrong_name_desc));

    if let Some(other_ca) = optional_material("AI_GUARD_MYSQL_GATEWAY_OTHER_CA") {
        let mut entry = good.clone();
        entry["storage"]["ca_file"] = json!(other_ca);
        cases.push(("wrong CA", entry, good_descriptor.clone()));
    }
    if fixture.client_identity.is_some() {
        let mut no_certificate = good.clone();
        no_certificate["storage"]["authentication"] = json!({"mode": "password"});
        cases.push((
            "missing client certificate",
            no_certificate,
            good_descriptor.clone(),
        ));
        for (label, cert, key) in [
            (
                "expired client certificate",
                "AI_GUARD_MYSQL_GATEWAY_EXPIRED_CERT",
                "AI_GUARD_MYSQL_GATEWAY_EXPIRED_KEY",
            ),
            (
                "foreign client certificate",
                "AI_GUARD_MYSQL_GATEWAY_FOREIGN_CERT",
                "AI_GUARD_MYSQL_GATEWAY_FOREIGN_KEY",
            ),
        ] {
            if let (Some(cert), Some(key)) = (optional_material(cert), optional_material(key)) {
                let mut entry = good.clone();
                entry["storage"]["authentication"] = json!({
                    "mode": "password_and_mtls",
                    "client_cert_file": cert,
                    "client_key_file": key,
                });
                cases.push((label, entry, good_descriptor.clone()));
            }
        }
    }
    // V1 owned_sources also refuses legacy runner/viewer token files fail-closed.
    let mut with_legacy_tokens = good.clone();
    let legacy_runner = registry.root.join("legacy-runner");
    let legacy_viewer = registry.root.join("legacy-viewer");
    private_write(&legacy_runner, RUNNER_A.as_bytes())?;
    private_write(&legacy_viewer, RUNNER_A.as_bytes())?;
    with_legacy_tokens["runner_token_file"] = json!(legacy_runner);
    with_legacy_tokens["viewer_token_file"] = json!(legacy_viewer);
    cases.push((
        "legacy technical credential files refused in owned_sources",
        with_legacy_tokens,
        good_descriptor.clone(),
    ));

    for (label, entry, desc) in &cases {
        registry.write_owned(
            installation_id,
            std::slice::from_ref(entry),
            Vec::new(),
            vec![desc.clone()],
        )?;
        assert_startup_refused(&registry, &[wrong_secret, RUNNER_A], label, None).await?;
        ensure!(
            audit_snapshot(&mut conn).await? == before,
            "{label}: the target changed"
        );
    }

    // Positive witness: the same target starts cleanly in V1 owned_sources mode,
    // records incarnation 1 at seq 6, serves /healthz=200, and closes legacy routes.
    registry.write_owned(installation_id, &[good], Vec::new(), vec![good_descriptor])?;
    let gateway = Gateway::start(&registry).await?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;
    let health = http.get(gateway.url("/healthz")).send().await?;
    ensure!(health.status() == StatusCode::OK, "owned gateway unhealthy");
    assert_legacy_route_closed(&http, &gateway, "/api/v1/integrity").await?;
    let (seq, kind) = head_event_kind(&mut conn).await?;
    ensure!(
        seq == 6 && kind == "control.review_authority.incarnation",
        "expected incarnation at seq 6, got ({seq}, {kind})"
    );
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn, server_uuid, &fixture.target.database).await?;
    let after = audit_snapshot(&mut conn).await?;
    ensure!(
        after.1.len() == before.1.len() + 1 && after.1.starts_with(&before.1),
        "positive witness wrote unexpected rows beyond incarnation"
    );
    Ok(())
}

async fn set_workload_projection_anchor(conn: &mut Conn, anchor: &[u8]) -> Result<u64> {
    const UPDATE: &str = "UPDATE ai_guard_workload_meta SET genesis_hash=? WHERE singleton=1";
    timeout(PROJECTION_SQL_DEADLINE, conn.exec_drop(UPDATE, (anchor,)))
        .await
        .map_err(|_| anyhow::anyhow!("QA workload projection update timed out"))?
        .map_err(|_| anyhow::anyhow!("QA workload projection update failed"))?;
    Ok(conn.affected_rows())
}

async fn with_unverifiable_workload_projection(
    conn: &mut Conn,
    observe: impl std::future::Future<Output = Result<()>>,
) -> Result<()> {
    let anchor = timeout(
        PROJECTION_SQL_DEADLINE,
        conn.query_first::<Vec<u8>, _>(
            "SELECT genesis_hash FROM ai_guard_workload_meta WHERE singleton=1",
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("QA workload anchor read timed out"))?
    .map_err(|_| anyhow::anyhow!("cannot read QA workload anchor"))?
    .context("prepared QA workload anchor is missing")?;
    let divergent = if anchor.starts_with(b"f") {
        [b'0'; 64]
    } else {
        [b'f'; 64]
    };
    let changed = set_workload_projection_anchor(conn, &divergent).await;
    let one_row_changed = matches!(&changed, Ok(1));
    let observation = match changed {
        Ok(1) => observe.await,
        Ok(_) => Err(anyhow::anyhow!(
            "QA workload projection fault did not change one row"
        )),
        Err(error) => Err(error),
    };
    let restored = set_workload_projection_anchor(conn, &anchor)
        .await
        .context("cannot restore QA workload projection")?;
    ensure!(
        restored == 1 || (!one_row_changed && restored == 0),
        "QA workload projection was not restored"
    );
    observation
}

#[tokio::test]
#[ignore = "requires a fresh empty private MySQL 8.4 QA schema and a built gateway"]
async fn gateway_requires_identity_and_workload_projections_before_listening() -> Result<()> {
    let fixture = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let (mut conn, server_uuid) = fresh_owned_gateway_schema(&fixture).await?;
    let installation_id = Uuid::new_v4();
    let registry = OwnedRegistry::new()?;

    // 1. Unprepared empty schema -> owned gateway refuses before listening without creating tables.
    let placeholder_target = OwnedTarget {
        tenant_id: "tenant-a".into(),
        schema_version: if fixture.client_identity.is_some() {
            15
        } else {
            14
        },
        server_uuid,
        operation_id: Uuid::new_v4(),
        installation_id,
        source_id: Uuid::new_v4(),
        anchor_hash: "0".repeat(64),
        port_override: None,
    };
    registry.write_owned(
        installation_id,
        &[placeholder_target.registry_entry(&fixture)?],
        Vec::new(),
        vec![placeholder_target.descriptor(&fixture)],
    )?;
    assert_startup_refused(&registry, &[], "unprepared empty schema", None).await?;
    let tables = conn
        .query_first::<u64, _>(
            "SELECT COUNT(*) FROM information_schema.TABLES \
             WHERE BINARY TABLE_SCHEMA = BINARY DATABASE()",
        )
        .await?;
    ensure!(tables == Some(0), "refused startup created tables");

    // 2. Publish fresh owned source -> verify foreign anchor refusal, then broken identity
    //    projection refusal, then broken workload projection refusal.
    let target = OwnedTarget::publish(
        &mut conn,
        &fixture,
        "tenant-a",
        server_uuid,
        installation_id,
    )
    .await?;
    let published_snapshot = audit_snapshot(&mut conn).await?;

    let mut foreign_desc = target.descriptor(&fixture);
    foreign_desc.authority_marker_receipt.hash = "0".repeat(64);
    registry.write_owned(
        installation_id,
        &[target.registry_entry(&fixture)?],
        Vec::new(),
        vec![foreign_desc],
    )?;
    assert_startup_refused(&registry, &[], "foreign creation anchor", None).await?;
    ensure!(audit_snapshot(&mut conn).await? == published_snapshot);

    registry.write_owned(
        installation_id,
        &[target.registry_entry(&fixture)?],
        Vec::new(),
        vec![target.descriptor(&fixture)],
    )?;

    with_unverifiable_identity_projection(&mut conn, None, async {
        assert_startup_refused(&registry, &[], "unverifiable identity projection", None).await
    })
    .await?;
    ensure!(audit_snapshot(&mut conn).await? == published_snapshot);

    with_unverifiable_workload_projection(&mut conn, async {
        assert_startup_refused(&registry, &[], "unverifiable workload projection", None).await
    })
    .await?;
    ensure!(audit_snapshot(&mut conn).await? == published_snapshot);

    // 3. Intact projections -> owned gateway starts cleanly, records incarnation 1, stops cleanly.
    let gateway = Gateway::start(&registry).await?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;
    ensure!(
        http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK,
        "owned gateway unhealthy after projections verified"
    );
    let (seq, kind) = head_event_kind(&mut conn).await?;
    ensure!(seq == 6 && kind == "control.review_authority.incarnation");
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn, server_uuid, &fixture.target.database).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_appends_to_the_prepared_target_and_replays_after_restart() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

    // 1. First V1 owned gateway start records incarnation 1 on A and B, closes legacy routes.
    let gateway = Gateway::start(&registry).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);
    let legacy_post = http
        .post(gateway.url("/api/v1/events"))
        .bearer_auth(RUNNER_A)
        .json(&ModelEvent::new("qa.sql06.closed"))
        .send()
        .await?;
    ensure!(legacy_post.status() == StatusCode::SERVICE_UNAVAILABLE);
    let (seq_a, kind_a) = head_event_kind(&mut conn_a).await?;
    let (seq_b, kind_b) = head_event_kind(&mut conn_b).await?;
    ensure!(seq_a == 6 && kind_a == "control.review_authority.incarnation");
    ensure!(seq_b == 6 && kind_b == "control.review_authority.incarnation");
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let prefix_a = audit_snapshot(&mut conn_a).await?;
    let witness_b = audit_snapshot(&mut conn_b).await?;

    // 2. Append ordinary event to owned target A; B stays untouched.
    let mut event = ModelEvent::new("qa.sql06.append");
    event.data = json!({"marker": "append-only-to-a"});
    let receipt = {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let stored = store_a.append(event.clone()).await?;
        ensure!(
            stored.seq == prefix_a.0.3 + 1,
            "append did not extend A's head"
        );
        stored
    };
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    ensure!(audit_snapshot(&mut conn_b).await? == witness_b, "B changed");

    // 3. Restart real V1 owned gateway -> verifies appended chain + records incarnation 2 at seq 8.
    let restarted = Gateway::start(&registry).await?;
    ensure!(http.get(restarted.url("/healthz")).send().await?.status() == StatusCode::OK);
    let (seq_a2, kind_a2) = head_event_kind(&mut conn_a).await?;
    ensure!(
        seq_a2 == receipt.seq + 1 && kind_a2 == "control.review_authority.incarnation",
        "restarted owned gateway did not chain incarnation 2 after append"
    );
    restarted.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    // 4. Replay exact event after restart -> returns identical receipt without appending a duplicate row.
    let before_replay_a = audit_snapshot(&mut conn_a).await?;
    let before_replay_b = audit_snapshot(&mut conn_b).await?;
    {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let replay = store_a.append(event).await?;
        ensure!(
            serde_json::to_value(&replay)? == serde_json::to_value(&receipt)?,
            "replay after restart returned a different receipt"
        );
    }
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    ensure!(
        audit_snapshot(&mut conn_a).await? == before_replay_a,
        "replay appended a duplicate row"
    );
    ensure!(
        audit_snapshot(&mut conn_b).await? == before_replay_b,
        "B changed during A replay"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_revokes_mysql_workload_binding_and_replays_after_restart() -> Result<()> {
    let gateway_program = optional_material("AI_GUARD_MYSQL_REVOKE_QA_GATEWAY")
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_agentsandbox")));
    ensure!(
        gateway_program.is_absolute() && gateway_program.is_file(),
        "MySQL revocation QA requires an absolute path to a gateway executable"
    );
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;

    let issue = |digest: [u8; 32]| WorkloadBindingIssueV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        credential_id: Uuid::new_v4().to_string(),
        expected_revision: 0,
        subject: WorkloadSubjectV1::Broker {
            broker_id: Uuid::new_v4().to_string(),
            incarnation_id: Uuid::new_v4().to_string(),
        },
        sha256_digest: hex::encode(digest),
        expires_at: (chrono::Utc::now() + chrono::Duration::minutes(5))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

    // 1. Real V1 owned gateway starts on fresh pair, closes legacy workload revocation route, stops cleanly.
    let gateway = Gateway::start_command(registry.command_for(&gateway_program)).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);
    let closed = http
        .post(gateway.url(&format!(
            "/api/v1/workload-bindings/{}/revoke",
            Uuid::new_v4()
        )))
        .bearer_auth(RUNNER_A)
        .json(&json!({}))
        .send()
        .await?;
    ensure!(closed.status() == StatusCode::SERVICE_UNAVAILABLE);
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let before_b = audit_snapshot(&mut conn_b).await?;

    // 2. Issue + revoke workload binding on owned MySQL target A, verify control projections.
    let (binding, input, receipt, committed) = {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let binding = store_a
            .issue_workload_binding(&issue(Sha256::digest(Uuid::new_v4().as_bytes()).into()))
            .await?;
        let before_revoke = audit_snapshot(&mut conn_a).await?;
        let input = WorkloadBindingRevocationV1 {
            version: 1,
            operation_id: Uuid::new_v4().to_string(),
            credential_id: binding.credential_id.clone(),
            expected_revision: binding.revision,
        };
        let receipt = store_a.revoke_workload_binding(&input).await?;
        ensure!(receipt.credential_id == binding.credential_id);
        ensure!(receipt.revision == binding.revision + 1);
        ensure!(!receipt.replayed && receipt.audit_seq == binding.audit_seq + 1);
        let head = store_a.verify_control_projections().await?;
        ensure!(head.seq == receipt.audit_seq && head.hash == receipt.audit_hash);
        let committed = audit_snapshot(&mut conn_a).await?;
        ensure!(
            committed.1.len() == before_revoke.1.len() + 1
                && committed.1.starts_with(&before_revoke.1)
        );
        ensure!(audit_snapshot(&mut conn_b).await? == before_b);
        (binding, input, receipt, committed)
    };
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;

    // 3. Restart real V1 owned gateway -> proves full projection replay of workload revocation across restart.
    let restarted = Gateway::start_command(registry.command_for(&gateway_program)).await?;
    ensure!(http.get(restarted.url("/healthz")).send().await?.status() == StatusCode::OK);
    let (seq_a2, kind_a2) = head_event_kind(&mut conn_a).await?;
    ensure!(seq_a2 == receipt.audit_seq + 1 && kind_a2 == "control.review_authority.incarnation");
    restarted.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    // 4. After restart: idempotent replay, divergent conflict, and control-guard collision refusal.
    let after_restart_a = audit_snapshot(&mut conn_a).await?;
    let after_restart_b = audit_snapshot(&mut conn_b).await?;
    {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let replay = store_a.revoke_workload_binding(&input).await?;
        ensure!(
            replay
                == WorkloadBindingReceiptV1 {
                    replayed: true,
                    ..receipt.clone()
                }
        );
        let divergent_input = WorkloadBindingRevocationV1 {
            expected_revision: receipt.revision,
            ..input.clone()
        };
        ensure!(
            store_a
                .revoke_workload_binding(&divergent_input)
                .await
                .is_err(),
            "divergent workload revocation must fail"
        );
        ensure!(audit_snapshot(&mut conn_a).await? == after_restart_a);

        // Collision guard inside the Store transaction refuses a colliding digest even for a replayable operation.
        let runner_digest: [u8; 32] = Sha256::digest(RUNNER_A.as_bytes()).into();
        let collision = store_a
            .issue_workload_binding(&issue(runner_digest))
            .await?;
        let with_collision = audit_snapshot(&mut conn_a).await?;
        ensure!(
            collision.audit_seq == after_restart_a.0.3 + 1
                && with_collision.1.len() == after_restart_a.1.len() + 1
                && with_collision.1.starts_with(&committed.1)
        );
        let rejected = with_control_guard(runner_digest, store_a.revoke_workload_binding(&input))
            .await
            .expect_err("colliding digest must refuse historical revocation receipt");
        ensure!(
            rejected.downcast_ref::<ControlGuardRefused>()
                == Some(&ControlGuardRefused(ControlCollision::Workload))
        );
        ensure!(audit_snapshot(&mut conn_a).await? == with_collision);
        ensure!(audit_snapshot(&mut conn_b).await? == after_restart_b);
    }
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    let _ = binding;
    Ok(())
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_commits_ordinary_batch_and_replays_after_restart() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

    // 1. Initial real V1 owned gateway start + legacy batch route refusal.
    let gateway = Gateway::start(&registry).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);
    let legacy_batch = http
        .post(gateway.url("/api/v1/events/batch"))
        .bearer_auth(RUNNER_A)
        .json(&json!({"events": [ModelEvent::new("activity.channel")]}))
        .send()
        .await?;
    ensure!(legacy_batch.status() == StatusCode::SERVICE_UNAVAILABLE);
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let prefix_a = batch_snapshot(&mut conn_a).await?;
    let witness_b = batch_snapshot(&mut conn_b).await?;

    // 2. Commit ordinary batch [first, second, first] on owned MySQL target A + verify divergent conflict.
    let first = ModelEvent::new("activity.channel");
    let second = ModelEvent::new("activity.coverage");
    let batch_input = vec![first.clone(), second.clone(), first.clone()];
    let seq = prefix_a.0.3;
    let committed_receipts = {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let receipts = store_a.append_batch(batch_input.clone()).await?;
        let [one, two, repeated] = receipts.as_slice() else {
            anyhow::bail!("batch did not acknowledge all 3 positions");
        };
        ensure!(
            one.seq == seq + 1
                && one.event.id == first.id
                && two.seq == seq + 2
                && two.event.id == second.id
                && serde_json::to_value(repeated)? == serde_json::to_value(one)?,
            "batch acknowledgement did not preserve request order and duplicate receipt"
        );
        let committed_a = batch_snapshot(&mut conn_a).await?;
        ensure!(committed_a.1.starts_with(&prefix_a.1));
        let [row_one, row_two] = &committed_a.1[prefix_a.1.len()..] else {
            anyhow::bail!("batch did not persist exactly two events")
        };
        ensure!(
            row_one.0 == seq + 1
                && row_one.1.as_slice() == first.id.as_bytes()
                && row_one.3.as_slice() == prefix_a.0.4.as_bytes()
                && row_two.0 == seq + 2
                && row_two.1.as_slice() == second.id.as_bytes()
                && row_two.3 == row_one.4
                && committed_a.0.3 == row_two.0
                && committed_a.0.4.as_bytes() == row_two.4.as_slice()
                && batch_snapshot(&mut conn_b).await? == witness_b,
            "batch did not durably extend only target A in receipt order"
        );

        let next = ModelEvent::new("activity.channel");
        let mut divergent = first.clone();
        divergent.data = json!({"marker": "divergent synthetic event content"});
        let conflict = store_a
            .append_batch(vec![next, divergent])
            .await
            .expect_err("divergent batch must fail with BatchConflict");
        ensure!(
            conflict.is::<BatchConflict>(),
            "expected BatchConflict on divergent batch"
        );
        ensure!(
            batch_snapshot(&mut conn_a).await? == committed_a
                && batch_snapshot(&mut conn_b).await? == witness_b,
            "batch conflict mutated an audit"
        );
        receipts
    };
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;

    // 3. Restart real V1 owned gateway -> verifies committed batch chain + records incarnation 2.
    let restarted = Gateway::start(&registry).await?;
    ensure!(http.get(restarted.url("/healthz")).send().await?.status() == StatusCode::OK);
    let (seq_a2, kind_a2) = head_event_kind(&mut conn_a).await?;
    ensure!(seq_a2 == seq + 3 && kind_a2 == "control.review_authority.incarnation");
    restarted.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    // 4. Replay batch after restart -> identical receipts and zero extra rows.
    let before_replay_a = batch_snapshot(&mut conn_a).await?;
    let before_replay_b = batch_snapshot(&mut conn_b).await?;
    {
        let store_a = target_a.open_verified_runtime_store(&a).await?;
        let replayed = store_a.append_batch(batch_input).await?;
        ensure!(
            serde_json::to_vec(&replayed)? == serde_json::to_vec(&committed_receipts)?,
            "batch replay after restart returned a different acknowledgement"
        );
    }
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    ensure!(
        batch_snapshot(&mut conn_a).await? == before_replay_a
            && batch_snapshot(&mut conn_b).await? == before_replay_b,
        "batch replay mutated an audit"
    );
    Ok(())
}

async fn set_identity_projection_anchor(conn: &mut Conn, anchor: &[u8]) -> Result<u64> {
    const UPDATE: &str = "UPDATE ai_guard_identity_meta SET genesis_hash=? WHERE singleton=1";
    timeout(PROJECTION_SQL_DEADLINE, conn.exec_drop(UPDATE, (anchor,)))
        .await
        .map_err(|_| anyhow::anyhow!("QA identity projection update timed out"))?
        .map_err(|_| anyhow::anyhow!("QA identity projection update failed"))?;
    Ok(conn.affected_rows())
}

pub(super) async fn with_unverifiable_identity_projection(
    conn: &mut Conn,
    invalid_anchor: Option<[u8; 64]>,
    observe: impl std::future::Future<Output = Result<()>>,
) -> Result<()> {
    let anchor = timeout(
        PROJECTION_SQL_DEADLINE,
        conn.query_first::<Vec<u8>, _>(
            "SELECT genesis_hash FROM ai_guard_identity_meta WHERE singleton=1",
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("QA identity anchor read timed out"))?
    .map_err(|_| anyhow::anyhow!("cannot read QA identity anchor"))?
    .context("prepared QA identity anchor is missing")?;
    let divergent = invalid_anchor.unwrap_or_else(|| {
        if anchor.starts_with(b"f") {
            [b'0'; 64]
        } else {
            [b'f'; 64]
        }
    });
    let changed = set_identity_projection_anchor(conn, &divergent).await;
    let one_row_changed = matches!(&changed, Ok(1));
    let observation = match changed {
        Ok(1) => observe.await,
        Ok(_) => Err(anyhow::anyhow!(
            "QA identity projection fault did not change one row"
        )),
        Err(error) => Err(error),
    };
    let restored = set_identity_projection_anchor(conn, &anchor)
        .await
        .context("cannot restore QA identity projection")?;
    ensure!(
        restored == 1 || (!one_row_changed && restored == 0),
        "QA identity projection was not restored"
    );
    observation
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_reports_unverified_selected_mysql_audit_and_recovers() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

    // 1. Healthy startup on both targets.
    let gateway = Gateway::start(&registry).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let before_a = audit_snapshot(&mut conn_a).await?;
    let before_b = audit_snapshot(&mut conn_b).await?;

    // 2. Corrupt B's identity projection: A remains independently verifiable while B fails
    //    verification and the owned gateway fails closed on startup without mutating A or B.
    with_unverifiable_identity_projection(&mut conn_b, None, async {
        {
            let store_a = target_a.runtime_store(&a)?;
            let head_a = store_a.verify_control_projections().await?;
            ensure!(
                head_a.seq == before_a.0.3,
                "A lost verified projection access"
            );
        }
        wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;

        {
            let store_b = target_b.runtime_store(&b)?;
            ensure!(
                store_b.verify_control_projections().await.is_err(),
                "B verified despite corrupted identity projection"
            );
        }
        assert_startup_refused(&registry, &[], "unverified B identity projection", None).await?;
        Ok(())
    })
    .await?;
    let after_fault_a = audit_snapshot(&mut conn_a).await?;
    ensure!(
        after_fault_a.1.starts_with(&before_a.1) && after_fault_a.1.len() <= before_a.1.len() + 1,
        "A audit lost prefix or wrote unexpected rows during B fault"
    );
    if after_fault_a.1.len() == before_a.1.len() + 1 {
        let (_, kind_a) = head_event_kind(&mut conn_a).await?;
        ensure!(
            kind_a == "control.review_authority.incarnation",
            "unexpected non-incarnation row on A during B fault: {kind_a}"
        );
    }
    ensure!(
        audit_snapshot(&mut conn_b).await? == before_b,
        "B audit changed during B fault"
    );

    // 3. Recovery: after B's projection is restored, owned gateway starts cleanly again.
    let recovered = Gateway::start(&registry).await?;
    ensure!(
        http.get(recovered.url("/healthz")).send().await?.status() == StatusCode::OK,
        "owned gateway did not recover after B projection repair"
    );
    let (seq_a2, kind_a2) = head_event_kind(&mut conn_a).await?;
    let (seq_b2, kind_b2) = head_event_kind(&mut conn_b).await?;
    ensure!(seq_a2 == after_fault_a.0.3 + 1 && kind_a2 == "control.review_authority.incarnation");
    ensure!(seq_b2 == before_b.0.3 + 1 && kind_b2 == "control.review_authority.incarnation");
    recovered.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_retains_verified_neighbor_collisions_during_projection_failure() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;
    let runner_a_digest: [u8; 32] = Sha256::digest(RUNNER_A.as_bytes()).into();

    // Seed a workload binding carrying runner_a_digest on neighbor B.
    let head_b = {
        let store_b = target_b.open_verified_runtime_store(&b).await?;
        store_b
            .issue_workload_binding(&WorkloadBindingIssueV1 {
                version: 1,
                operation_id: Uuid::new_v4().to_string(),
                credential_id: Uuid::new_v4().to_string(),
                expected_revision: 0,
                subject: WorkloadSubjectV1::Broker {
                    broker_id: Uuid::new_v4().to_string(),
                    incarnation_id: Uuid::new_v4().to_string(),
                },
                sha256_digest: hex::encode(runner_a_digest),
                expires_at: (chrono::Utc::now() + chrono::Duration::minutes(5))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            })
            .await?;
        store_b.verify_control_projections().await?
    };
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

    // 1. Real V1 owned gateway opens both tenants and closes legacy routes.
    let gateway = Gateway::start(&registry).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);
    assert_legacy_route_closed(&http, &gateway, "/api/v1/integrity").await?;
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    let before_a = audit_snapshot(&mut conn_a).await?;
    let before_b = audit_snapshot(&mut conn_b).await?;

    // 2. While B's identity projection is corrupted, B fails verification and owned gateway refuses
    //    to start (fail-closed), preserving both A and B.
    with_unverifiable_identity_projection(&mut conn_b, None, async {
        {
            let store_b = target_b.runtime_store(&b)?;
            ensure!(
                store_b.verify().await.is_err(),
                "B remained verifiable during identity projection fault"
            );
        }
        assert_startup_refused(&registry, &[RUNNER_A], "corrupted neighbor B", None).await?;
        Ok(())
    })
    .await?;

    // 3. After B recovers, B still retains the verified collision on runner_a_digest and blocks
    //    any write guarded by that digest, and owned gateway restarts cleanly.
    {
        let store_b = target_b.runtime_store(&b)?;
        let verified_b = store_b.verify_control_projections().await?;
        ensure!(verified_b.seq == head_b.seq + 1);
        let refused = with_control_guard(
            runner_a_digest,
            store_b.append(ModelEvent::new("qa.neighbor.collision")),
        )
        .await
        .expect_err("colliding digest must remain refused after neighbor recovery");
        ensure!(
            refused.downcast_ref::<ControlGuardRefused>()
                == Some(&ControlGuardRefused(ControlCollision::Workload))
        );
    }
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;
    let after_fault_a = audit_snapshot(&mut conn_a).await?;
    ensure!(
        after_fault_a.1.starts_with(&before_a.1) && after_fault_a.1.len() <= before_a.1.len() + 1,
        "A lost prefix or wrote unexpected rows"
    );
    if after_fault_a.1.len() == before_a.1.len() + 1 {
        let (_, kind_a) = head_event_kind(&mut conn_a).await?;
        ensure!(kind_a == "control.review_authority.incarnation");
    }
    ensure!(audit_snapshot(&mut conn_b).await? == before_b, "B changed");

    let recovered = Gateway::start(&registry).await?;
    ensure!(http.get(recovered.url("/healthz")).send().await?.status() == StatusCode::OK);
    recovered.stop().await?;
    wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires a fresh empty private MySQL 8.4 QA schema and a built gateway"]
async fn gateway_issues_sqlite_workload_credential_when_mysql_neighbor_verifies() -> Result<()> {
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let (mut conn_b, server_b) = fresh_owned_gateway_schema(&b).await?;
    let registry = OwnedRegistry::new()?;

    // 1. Bootstrap a native owned SQLite tenant A with an initial nominative local operator.
    let max_events = owned_max_events()?;
    let sqlite_dir = registry.root.join("native-sqlite-a");
    let default_quota = QuotaPolicyV1::default();
    let sqlite_install = initialize_fresh_owned_sqlite(
        &sqlite_dir,
        "tenant-a",
        max_events,
        Some(InitialOwnedOperator::administrator(
            "SQLite Operator",
            "engineering",
        )),
        |_registry_file, revision| {
            let policies = [HumanTenantPublicPoliciesV1 {
                tenant_id: "tenant-a",
                worker_quota: &default_quota,
                audit_capacity_policy: None,
                workload_audit_policy: None,
                relay_retention_policy: None,
                source16_egress_limits: None,
                held_create_policy: None,
                session_reservation_policy: None,
                session_recovery_policy: None,
                session_control_recovery_policy: None,
            }];
            public_control_digest_v1(&ResolvedHumanControlPublicV1::resolve(
                revision, max_events, policies, None,
            )?)
        },
    )?;
    let sqlite_closure =
        HumanAuthorityClosureV1::from_bytes(&std::fs::read(&sqlite_install.manifest)?)?;
    let installation_id = sqlite_closure.installation_id;
    let sqlite_registry: Value = serde_json::from_slice(&std::fs::read(&sqlite_install.registry)?)?;
    let sqlite_entry = sqlite_registry["tenants"][0].clone();
    let operator_files = sqlite_install
        .initial_operator
        .context("initial operator credential file missing")?;
    let human_proof = std::fs::read_to_string(&operator_files.credential_file)?
        .trim_end_matches(['\r', '\n'])
        .to_owned();

    // 2. Publish owned MySQL neighbor B under the same installation_id.
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;
    let before_b = audit_snapshot(&mut conn_b).await?;

    // 3. Build mixed union (native owned SQLite A + owned MySQL B) and start real V1 owned gateway.
    registry.write_owned(
        installation_id,
        &[sqlite_entry, target_b.registry_entry(&b)?],
        sqlite_closure.sources.clone(),
        vec![target_b.descriptor(&b)],
    )?;

    let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;
    let gateway = Gateway::start(&registry).await?;
    ensure!(http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK);

    // 4. Nominative human authentication succeeds on SQLite tenant A while legacy routes stay closed.
    let identity_resp = http
        .get(gateway.url("/api/v1/human/identity"))
        .bearer_auth(&human_proof)
        .send()
        .await?;
    ensure!(
        identity_resp.status() == StatusCode::OK,
        "nominative human identity failed on mixed SQLite+MySQL owned gateway: {}",
        identity_resp.status()
    );
    let identity: HumanIdentityV1 = identity_resp.json().await?;
    ensure!(
        identity.authentication.method == "local_credential"
            && !identity.contexts_complete
            && !identity.contexts.is_empty()
            && identity.contexts.iter().all(|c| c.tenant_id == "tenant-a"),
        "mixed union human identity unexpected: method={}, complete={}, contexts={:?}",
        identity.authentication.method,
        identity.contexts_complete,
        identity
            .contexts
            .iter()
            .map(|c| &c.tenant_id)
            .collect::<Vec<_>>()
    );
    assert_legacy_route_closed(&http, &gateway, "/api/v1/events").await?;
    gateway.stop().await?;
    wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

    // 5. Verify both tenants recorded their incarnation and MySQL B stayed isolated.
    let (seq_b, kind_b) = head_event_kind(&mut conn_b).await?;
    ensure!(
        seq_b == before_b.0.3 + 1 && kind_b == "control.review_authority.incarnation",
        "MySQL neighbor B did not record exactly its incarnation"
    );
    let after_b = audit_snapshot(&mut conn_b).await?;
    ensure!(
        after_b.1.len() == before_b.1.len() + 1 && after_b.1.starts_with(&before_b.1),
        "SQLite operations mutated MySQL neighbor B beyond its incarnation"
    );
    let sqlite_db = rusqlite::Connection::open_with_flags(
        sqlite_dir.join("events.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let sqlite_incarnations: i64 = sqlite_db.query_row(
        "SELECT COUNT(*) FROM events WHERE kind = 'control.review_authority.incarnation'",
        [],
        |row| row.get(0),
    )?;
    ensure!(
        sqlite_incarnations >= 1,
        "native owned SQLite tenant did not record its incarnation"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires a fresh prepared private MySQL 8.4 QA schema and a writer account"]
async fn ordinary_batch_is_atomic_and_replays_in_request_order() -> Result<()> {
    let fixture = FixtureFiles::open_gateway("AI_GUARD_MYSQL_ACTIVITY_QA_CONFIG")?;
    let mut conn = fresh_gateway_schema(&fixture).await?;
    let genesis = fixture.initialize("tenant-a").await?;
    let open = |max_events| {
        fixture.target.open(
            &fixture.target.username,
            fixture.credentials(&fixture.reader_password)?,
            "tenant-a",
            fixture.target.namespace,
            max_events,
        )
    };
    let store = open(128)?;
    let mut first = ModelEvent::new("activity.channel");
    first.data = json!({"message": SECRET});
    let second = ModelEvent::new("activity.coverage");
    let input = vec![first.clone(), second.clone(), first.clone()];
    let receipts = store.append_batch(input.clone()).await?;
    let [one, two, repeated] = receipts.as_slice() else {
        anyhow::bail!("the batch must acknowledge all three positions")
    };
    ensure!(
        one.seq == genesis.seq + 1
            && one.prev_hash == genesis.hash
            && one.event.id == first.id
            && one.event.data["message"] == "[REDACTED]"
            && two.seq == one.seq + 1
            && two.prev_hash == one.hash
            && two.event.id == second.id
            && serde_json::to_value(repeated)? == serde_json::to_value(one)?,
        "the batch lost masking, ordering, chaining or duplicate replay"
    );
    let committed = store.verify().await?;
    ensure!(committed.seq == two.seq && committed.hash == two.hash);
    let snapshot = audit_snapshot(&mut conn).await?;
    ensure!(
        store.append_batch(Vec::new()).await.is_err()
            && store.append_batch(vec![first.clone(); 65]).await.is_err()
            && audit_snapshot(&mut conn).await? == snapshot,
        "out-of-bound batches must be refused"
    );

    let next = ModelEvent::new("activity.channel");
    let mut divergent = first.clone();
    divergent.data = json!({"message": "different synthetic content"});
    let conflict = store
        .append_batch(vec![next.clone(), divergent])
        .await
        .err()
        .context("a divergent existing id must refuse the batch")?;
    ensure!(
        conflict.is::<BatchConflict>(),
        "expected a typed batch conflict"
    );
    ensure!(
        store.verify().await? == committed && audit_snapshot(&mut conn).await? == snapshot,
        "conflict changed the confirmed head or persisted a partial batch"
    );

    let limited = open(5)?;
    ensure!(limited.verify().await? == committed);
    let too_many = vec![next.clone(), ModelEvent::new("activity.channel")];
    let capacity = limited
        .append_batch(too_many)
        .await
        .err()
        .context("a batch exceeding the ordinary reserve must be refused")?;
    ensure!(
        capacity.downcast_ref::<AuditCapacityFailureV1>()
            == Some(&AuditCapacityFailureV1::OrdinaryWriteBudgetExhausted),
        "expected the cumulative ordinary reserve refusal"
    );
    ensure!(
        limited.verify().await? == committed && audit_snapshot(&mut conn).await? == snapshot,
        "capacity refusal changed the confirmed head or persisted a partial batch"
    );

    let reopened = open(128)?;
    let replayed = reopened.append_batch(input).await?;
    ensure!(
        serde_json::to_vec(&replayed)? == serde_json::to_vec(&receipts)?
            && reopened.verify().await? == committed
            && audit_snapshot(&mut conn).await? == snapshot,
        "reopening changed the original receipts or audit state"
    );
    let following = limited.append_batch(vec![next.clone()]).await?;
    ensure!(
        following.len() == 1
            && following[0].seq == committed.seq + 1
            && following[0].prev_hash == committed.hash
            && following[0].event.id == next.id,
        "a refused batch spent capacity or retained a partial receipt"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires a fresh prepared private MySQL 8.4 QA schema"]
async fn the_control_guard_refuses_inside_the_append_transaction() -> Result<()> {
    let fixture = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let mut conn = fresh_gateway_schema(&fixture).await?;
    prepare_gateway_target(&mut conn, &fixture, "tenant-a", &DIGEST_A).await?;
    let before = audit_snapshot(&mut conn).await?;
    let store = fixture.reader("tenant-a", fixture.target.namespace)?;

    // The credential is bound to a human in the verified prefix: refuse and
    // roll back with no event and no head change.
    let refused = with_control_guard(DIGEST_A, store.append(ModelEvent::new("qa.guard.refused")))
        .await
        .expect_err("a colliding technical credential must not append");
    ensure!(refused.downcast_ref::<ControlGuardRefused>().is_some());
    ensure!(
        audit_snapshot(&mut conn).await? == before,
        "the refusal wrote"
    );

    let unrelated: [u8; 32] = Sha256::digest(RUNNER_A.as_bytes()).into();
    let stored = with_control_guard(
        unrelated,
        store.append(ModelEvent::new("qa.guard.accepted")),
    )
    .await?;
    ensure!(stored.seq == before.0.3 + 1);
    Ok(())
}

#[tokio::test]
#[ignore = "requires two fresh prepared private MySQL 8.4 QA schemas"]
async fn owned_origin_probe_refuses_a_held_schema_and_preserves_both_audits() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let (mut conn_a, mut conn_b) = fresh_gateway_pair(&a, &b).await?;
    let head_a = prepare_gateway_target(&mut conn_a, &a, "tenant-a", &DIGEST_A).await?;
    let head_b = prepare_gateway_target(&mut conn_b, &b, "tenant-b", &DIGEST_B).await?;
    let before_a = audit_snapshot(&mut conn_a).await?;
    let before_b = audit_snapshot(&mut conn_b).await?;
    let server: String = conn_a
        .query_first("SELECT @@GLOBAL.server_uuid")
        .await?
        .context("missing server UUID in the owned-origin fixture")?;
    let server = Uuid::parse_str(&server)?;
    let store_a = a.reader("tenant-a", a.target.namespace)?;
    let store_b = b.reader("tenant-b", b.target.namespace)?;

    // Hold exactly the lock of A's physical database through another verified
    // session. B has its own lock and must remain independently readable.
    let mut scope = b"ai-guard:owned-mysql-source:v1\0".to_vec();
    scope.extend_from_slice(server.as_bytes());
    scope.extend_from_slice(a.target.database.as_bytes());
    let lock = hex::encode(Sha256::digest(scope));
    let acquired: Option<i64> = conn_a.exec_first("SELECT GET_LOCK(?, 0)", (&lock,)).await?;
    ensure!(acquired == Some(1), "fixture could not take the lock for A");
    let contested = store_a
        .verify_owned_origin(server, head_a.seq, &head_a.hash)
        .await;
    let independent = store_b
        .verify_owned_origin(server, head_b.seq, &head_b.hash)
        .await;
    let released: Option<i64> = conn_a
        .exec_first("SELECT RELEASE_LOCK(?)", (&lock,))
        .await?;
    ensure!(
        released == Some(1),
        "fixture could not confirm lock release"
    );
    ensure!(
        contested
            .expect_err("a second owner must refuse")
            .to_string()
            == "MySQL owned audit target is already held"
    );
    ensure!(independent? == head_b);
    ensure!(
        store_a
            .verify_owned_origin(Uuid::new_v4(), head_a.seq, &head_a.hash)
            .await
            .is_err()
    );
    ensure!(
        store_a
            .verify_owned_origin(server, head_a.seq + 1, &head_a.hash)
            .await
            .is_err()
    );
    let wrong_namespace = a.reader("tenant-a", b.target.namespace)?;
    ensure!(
        wrong_namespace
            .verify_owned_origin(server, head_a.seq, &head_a.hash)
            .await
            .is_err()
    );
    ensure!(
        store_a
            .verify_owned_origin(server, head_a.seq, &head_a.hash)
            .await?
            == head_a
    );
    let remaining_owner = conn_a
        .exec_first::<Option<u64>, _, _>("SELECT IS_USED_LOCK(?)", (&lock,))
        .await?;
    ensure!(
        remaining_owner == Some(None),
        "preflight did not release A's lock"
    );
    ensure!(audit_snapshot(&mut conn_a).await? == before_a);
    ensure!(audit_snapshot(&mut conn_b).await? == before_b);
    Ok(())
}
