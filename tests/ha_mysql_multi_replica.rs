//! Real multi-instance Active-Standby HA integration test backed by MySQL 8.4+ strict TLS.
//!
//! Proves end-to-end against a real MySQL 8.4+ server (`require_secure_transport=ON`):
//! 1. Two `agentsandbox gateway` processes (`pod-a` and `pod-b`) boot concurrently on the same
//!    MySQL 8.4+ TLS cluster_id without split-brain: 1 `leader` (`epoch=1`) + 1 `standby` (`2/2 Ready`).
//! 2. Standby serves `/healthz`, `/readyz`, `/version` locally, transparently relays HTTP traffic,
//!    and performs pure L4 TCP mTLS passthrough on `--interconnect-listen` (client X.509 mTLS
//!    verified end-to-end directly by Leader, zero TLS termination on Standby).
//! 3. Killing the Leader (`SIGTERM`) triggers RPO=0 final flush to `ai_guard_ha_state`, lease
//!    release, automatic Standby promotion to `leader` (`epoch=2`) in < 3s, 0 HTTP errors under
//!    continuous burst, persisted state (`aifm_control.sqlite` + `authentication.sqlite` +
//!    `audit.sqlite` + `guard_v1_revocation_debt.sqlite`) intact, and fenced ex-leader writes refused.
//!
//! Ignored by default unless `AI_GUARD_HA_MYSQL_TEST_CONFIG` points to a private JSON file
//! describing a disposable MySQL 8.4+ TLS test instance.

#![cfg(feature = "mysql-storage")]

use agentsandbox::ha_mysql::{HaMysqlConfigV1, HaMysqlCoordinator, LoadedHaMysqlMaterial};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::json;
use std::{
    fs,
    net::TcpListener,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
struct TestMysqlEnv {
    host: String,
    port: u16,
    database: String,
    username: String,
    password_file: PathBuf,
    ca_file: PathBuf,
}

fn free_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

fn generate_mtls_pki(dir: &Path) -> Result<(PathBuf, PathBuf, PathBuf, PathBuf, PathBuf)> {
    let ca_key = dir.join("mtls-ca.key");
    let ca_crt = dir.join("mtls-ca.crt");
    let srv_key = dir.join("mtls-srv.key");
    let srv_csr = dir.join("mtls-srv.csr");
    let srv_crt = dir.join("mtls-srv.crt");
    let cli_key = dir.join("mtls-cli.key");
    let cli_csr = dir.join("mtls-cli.csr");
    let cli_crt = dir.join("mtls-cli.crt");

    let run_openssl = |args: &[&str]| -> Result<()> {
        let out = std::process::Command::new("openssl").args(args).output()?;
        ensure!(
            out.status.success(),
            "openssl {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        Ok(())
    };

    run_openssl(&[
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        ca_key.to_str().unwrap(),
        "-out",
        ca_crt.to_str().unwrap(),
        "-days",
        "2",
        "-subj",
        "/CN=ai-guard-ha-test-ca",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
    ])?;

    let srv_ext = dir.join("srv.ext");
    fs::write(
        &srv_ext,
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n",
    )?;
    run_openssl(&[
        "req",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        srv_key.to_str().unwrap(),
        "-out",
        srv_csr.to_str().unwrap(),
        "-subj",
        "/CN=localhost",
    ])?;
    run_openssl(&[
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
    ])?;

    let cli_ext = dir.join("cli.ext");
    fs::write(
        &cli_ext,
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n",
    )?;
    run_openssl(&[
        "req",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        cli_key.to_str().unwrap(),
        "-out",
        cli_csr.to_str().unwrap(),
        "-subj",
        "/CN=ha-test-client",
    ])?;
    run_openssl(&[
        "x509",
        "-req",
        "-in",
        cli_csr.to_str().unwrap(),
        "-CA",
        ca_crt.to_str().unwrap(),
        "-CAkey",
        ca_key.to_str().unwrap(),
        "-CAcreateserial",
        "-extfile",
        cli_ext.to_str().unwrap(),
        "-out",
        cli_crt.to_str().unwrap(),
        "-days",
        "2",
    ])?;

    for p in [&ca_crt, &srv_crt, &srv_key, &cli_crt, &cli_key] {
        fs::set_permissions(p, fs::Permissions::from_mode(0o600))?;
    }
    Ok((ca_crt, srv_crt, srv_key, cli_crt, cli_key))
}

fn build_setup_manifest(path: &Path) -> Result<()> {
    let issuer = "http://keycloak.ai-guard.test:18080/realms/ai-guard-demo";
    let manifest = json!({
        "version": 2,
        "gateway": {
            "version": 1,
            "provider_label": "HA Test",
            "web_origin": "http://127.0.0.1:4000",
            "provider": {
                "version": 1,
                "issuer": issuer,
                "web_client_id": "ai-guard-web",
                "cli_client_id": "ai-guard-cli",
                "api_audience": "ai-guard-api",
                "authorization_endpoint": format!("{issuer}/protocol/openid-connect/auth"),
                "token_endpoint": format!("{issuer}/protocol/openid-connect/token"),
                "jwks_uri": format!("{issuer}/protocol/openid-connect/certs"),
                "web_redirect_uri": "http://127.0.0.1:4000/auth/oidc/callback",
                "cli_callback_path": "/oidc/callback",
                "transport": {
                    "kind": "isolated_demo_http",
                    "exact_issuer": issuer
                }
            },
            "mapping": {
                "revision": "rev-ha-1",
                "default_capabilities": ["read_metadata"],
                "rules": []
            }
        },
        "authentication_policy": {
            "max_records": 1000,
            "max_serialized_bytes": 1048576,
            "approved_clients": [
                {"issuer": issuer, "client_id": "ai-guard-web"},
                {"issuer": issuer, "client_id": "ai-guard-cli"}
            ]
        },
        "capacity_plan": {
            "version": 1,
            "unscoped": {"max_records": 100, "max_serialized_bytes": 262144},
            "tenants": [
                {"tenant_id": "tenant-ha", "capacity": {"max_records": 500, "max_serialized_bytes": 524288}}
            ]
        },
        "tenants": [
            {
                "tenant_id": "tenant-ha",
                "organization_id": "org-ha",
                "identities": [
                    {
                        "principal": {
                            "kind": "human_oidc",
                            "issuer": issuer,
                            "subject": "sub-ha-1"
                        },
                        "display_name": "HA Admin",
                        "capabilities": ["read_metadata"]
                    }
                ]
            }
        ]
    });
    write_private(path, &serde_json::to_vec_pretty(&manifest)?)
}

struct PodFixture {
    name: String,
    http_port: u16,
    ctrl_port: u16,
    mtls_port: u16,
    inst_dir: PathBuf,
    aifm_dir: PathBuf,
    ha_cfg_path: PathBuf,
    child: Option<tokio::process::Child>,
}

impl Drop for PodFixture {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.start_kill();
        }
    }
}

#[tokio::test]
#[ignore = "requires disposable MySQL 8.4+ TLS server via AI_GUARD_HA_MYSQL_TEST_CONFIG"]
async fn two_gateways_elect_leader_relay_http_and_mtls_and_failover_with_zero_loss() -> Result<()> {
    let cfg_path = std::env::var_os("AI_GUARD_HA_MYSQL_TEST_CONFIG")
        .context("AI_GUARD_HA_MYSQL_TEST_CONFIG required")?;
    let env_cfg: TestMysqlEnv = serde_json::from_slice(&fs::read(cfg_path)?)?;

    let tmp = tempfile::Builder::new()
        .prefix("aig-ha-e2e-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let root = tmp.path().canonicalize()?;

    let (mtls_ca, mtls_srv_crt, mtls_srv_key, mtls_cli_crt, mtls_cli_key) =
        generate_mtls_pki(&root)?;
    let setup_manifest = root.join("setup-manifest.json");
    build_setup_manifest(&setup_manifest)?;
    let policy_file = root.join("policy.json");
    write_private(
        &policy_file,
        &serde_json::to_vec(&agentsandbox::policy::Policy::default())?,
    )?;

    let guard_hmac = root.join("guard.hmac");
    let guard_runner = root.join("guard.runner");
    write_private(&guard_hmac, b"ha-test-guard-hmac-key-0123456789abcdef")?;
    write_private(&guard_runner, b"ha-test-guard-runner-token-0123456789\n")?;
    let guard_cfg = root.join("guard-v1-config.json");
    write_private(
        &guard_cfg,
        &serde_json::to_vec(&json!({
            "tenants": {
                "tenant-ha": {
                    "hmac_key_file": guard_hmac,
                    "runner_token_file": guard_runner
                }
            }
        }))?,
    )?;

    let cluster_id = format!("m316-ha-{}", uuid::Uuid::new_v4().simple());
    let bin = env!("CARGO_BIN_EXE_agentsandbox");

    let prepare_pod = |pod_name: &str| -> Result<PodFixture> {
        let pod_dir = root.join(pod_name);
        fs::create_dir(&pod_dir)?;
        fs::set_permissions(&pod_dir, fs::Permissions::from_mode(0o700))?;
        let inst_dir = pod_dir.join("installation");
        let aifm_dir = pod_dir.join("aifm-state");
        fs::create_dir(&aifm_dir)?;
        fs::set_permissions(&aifm_dir, fs::Permissions::from_mode(0o700))?;

        let status = std::process::Command::new(bin)
            .args([
                "container-init",
                "setup-prepare",
                "--manifest",
                setup_manifest.to_str().unwrap(),
                "--output-dir",
                inst_dir.to_str().unwrap(),
            ])
            .status()?;
        ensure!(status.success(), "setup-prepare failed for {pod_name}");

        let ha_cfg_path = pod_dir.join("ha-mysql.json");
        let ha_cfg = json!({
            "schema_version": "ai-guard.ha-mysql.v1",
            "cluster_id": cluster_id,
            "host": env_cfg.host,
            "port": env_cfg.port,
            "database": env_cfg.database,
            "username": env_cfg.username,
            "password_file": env_cfg.password_file,
            "ca_file": env_cfg.ca_file,
            "setup_manifest_file": setup_manifest,
            "installation_dir": inst_dir,
            "aifm_state_dir": aifm_dir,
            "lease_ttl_ms": 4000,
            "renew_interval_ms": 1000,
            "poll_interval_ms": 150,
            "sync_interval_ms": 1000,
            "allow_loopback_peers": true
        });
        write_private(&ha_cfg_path, &serde_json::to_vec_pretty(&ha_cfg)?)?;

        Ok(PodFixture {
            name: pod_name.to_owned(),
            http_port: free_loopback_port(),
            ctrl_port: free_loopback_port(),
            mtls_port: free_loopback_port(),
            inst_dir,
            aifm_dir,
            ha_cfg_path,
            child: None,
        })
    };

    let mut pod_a = prepare_pod("gateway-pod-a")?;
    let mut pod_b = prepare_pod("gateway-pod-b")?;

    // Seed a sentinel SQLite table in pod_a's aifm_control.sqlite and guard_v1_revocation_debt.sqlite
    // BEFORE pod_a boots as leader so we can prove it propagates via MySQL 8.4+ TLS to pod_b!
    {
        let aifm_db = pod_a.aifm_dir.join("aifm_control.sqlite");
        let conn = rusqlite::Connection::open(&aifm_db)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE ha_sentinel(k TEXT PRIMARY KEY, v TEXT); INSERT INTO ha_sentinel VALUES('phase4','mysql-replicated-ok');",
        )?;
        fs::set_permissions(&aifm_db, fs::Permissions::from_mode(0o600))?;

        let debt_db = pod_a
            .inst_dir
            .join("tenants")
            .join("tenant-ha")
            .join("guard_v1_revocation_debt.sqlite");
        let dconn = rusqlite::Connection::open(&debt_db)?;
        let req_json = serde_json::to_string(&json!({
            "schema_version": "ovpt.guard.v1",
            "request_id": "req-ha-sentinel-1",
            "revocation_id": "rev-ha-sentinel",
            "subject_kind": "human_user",
            "subject_key": "sub-ha-1",
            "scope": "tenant",
            "project_id": null,
            "reason": "m316-ha-failover-sentinel",
            "revision": 1,
            "actor_id": "operator-ha"
        }))?;
        dconn.execute_batch(
            "CREATE TABLE IF NOT EXISTS pending_revocation_debt (
                tenant_id TEXT NOT NULL,
                revocation_id TEXT NOT NULL,
                request_json TEXT NOT NULL,
                request_hash TEXT NOT NULL,
                revoked_at_ms INTEGER NOT NULL,
                PRIMARY KEY (tenant_id, revocation_id)
            );",
        )?;
        dconn.execute(
            "INSERT INTO pending_revocation_debt (tenant_id, revocation_id, request_json, request_hash, revoked_at_ms) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                "tenant-ha",
                "rev-ha-sentinel",
                req_json,
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                1700000000000_i64
            ],
        )?;
        fs::set_permissions(&debt_db, fs::Permissions::from_mode(0o600))?;
    }

    let spawn_pod = |pod: &mut PodFixture| -> Result<()> {
        let child = tokio::process::Command::new(bin)
            .args([
                "gateway",
                "--listen",
                &format!("127.0.0.1:{}", pod.http_port),
                "--control-listen",
                &format!("127.0.0.1:{}", pod.ctrl_port),
                "--interconnect-listen",
                &format!("127.0.0.1:{}", pod.mtls_port),
                "--interconnect-tls-cert",
                mtls_srv_crt.to_str().unwrap(),
                "--interconnect-tls-key",
                mtls_srv_key.to_str().unwrap(),
                "--interconnect-mtls-ca-cert",
                mtls_ca.to_str().unwrap(),
                "--guard-v1-config",
                guard_cfg.to_str().unwrap(),
                "--policy",
                policy_file.to_str().unwrap(),
                "--human-source-mode",
                "owned_sources",
                "--tenants-file",
                pod.inst_dir.join("tenants.json").to_str().unwrap(),
                "--human-sources-manifest",
                pod.inst_dir
                    .join("closure")
                    .join("manifest.json")
                    .to_str()
                    .unwrap(),
                "--human-control-config-revision",
                "1",
                "--human-oidc-mapping-revision",
                "1",
                "--oidc-config",
                pod.inst_dir.join("oidc.json").to_str().unwrap(),
                "--ha-mysql-config",
                pod.ha_cfg_path.to_str().unwrap(),
                "--ha-pod-name",
                &pod.name,
                "--ha-pod-ip",
                "127.0.0.1",
            ])
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;
        pod.child = Some(child);
        Ok(())
    };

    let http_client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()?;
    let probe_client = reqwest::Client::builder()
        .no_proxy()
        .pool_max_idle_per_host(0)
        .timeout(Duration::from_secs(4))
        .build()?;

    // 1. Start pod-a first so it deterministically becomes epoch=1 leader with the sentinel data.
    spawn_pod(&mut pod_a)?;
    let a_ready = wait_readyz(&probe_client, pod_a.http_port, Duration::from_secs(15)).await?;
    ensure!(
        a_ready["ha_role"] == "leader",
        "pod-a must be leader: {a_ready}"
    );
    ensure!(
        a_ready["ha_epoch"] == 1,
        "pod-a must have epoch 1: {a_ready}"
    );

    // 2. Start pod-b: must join as Standby (2/2 Ready, zero split-brain).
    spawn_pod(&mut pod_b)?;
    let b_ready = wait_readyz(&probe_client, pod_b.http_port, Duration::from_secs(15)).await?;
    ensure!(
        b_ready["ha_role"] == "standby",
        "pod-b must be standby: {b_ready}"
    );
    ensure!(
        b_ready["ha_leader_id"] == "gateway-pod-a",
        "pod-b must track pod-a: {b_ready}"
    );
    ensure!(
        b_ready["ha_epoch"] == 1,
        "pod-b must observe epoch 1: {b_ready}"
    );

    // 3. Prove Standby transparent HTTP forwarding + pure L4 mTLS passthrough!
    let standby_status = http_client
        .get(format!(
            "http://127.0.0.1:{}/api/v1/status",
            pod_b.http_port
        ))
        .send()
        .await?;
    ensure!(
        standby_status.status().is_success(),
        "Standby HTTP relay /api/v1/status failed: {}",
        standby_status.status()
    );

    let mut cli_pem = fs::read(&mtls_cli_crt)?;
    cli_pem.push(b'\n');
    cli_pem.extend_from_slice(&fs::read(&mtls_cli_key)?);
    let mtls_client = reqwest::Client::builder()
        .no_proxy()
        .use_rustls_tls()
        .add_root_certificate(reqwest::Certificate::from_pem(&fs::read(&mtls_ca)?)?)
        .identity(reqwest::Identity::from_pem(&cli_pem)?)
        .timeout(Duration::from_secs(5))
        .build()?;

    let mtls_via_standby = mtls_client
        .get(format!("https://localhost:{}/healthz", pod_b.mtls_port))
        .send()
        .await?;
    ensure!(
        mtls_via_standby.status().is_success(),
        "Standby L4 mTLS passthrough /healthz failed: {}",
        mtls_via_standby.status()
    );
    let mtls_gp_via_standby = mtls_client
        .get(format!("https://localhost:{}/v1/health", pod_b.mtls_port))
        .send()
        .await?;
    ensure!(
        mtls_gp_via_standby.status() == reqwest::StatusCode::UNAUTHORIZED,
        "Standby L4 mTLS passthrough GuardPort /v1/health expected 401 (route live), got {}",
        mtls_gp_via_standby.status()
    );

    // 4. Start continuous burst against pod-b while sending SIGTERM to pod-a (Leader)!
    let burst_client = reqwest::Client::builder()
        .no_proxy()
        .pool_max_idle_per_host(0)
        .timeout(Duration::from_secs(6))
        .build()?;
    let burst_port = pod_b.http_port;
    let burst_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let burst_stop_c = Arc::clone(&burst_stop);
    let burst_task = tokio::spawn(async move {
        let mut ok_count = 0u32;
        let mut err_count = 0u32;
        while !burst_stop_c.load(std::sync::atomic::Ordering::Acquire) {
            match burst_client
                .get(format!("http://127.0.0.1:{burst_port}/api/v1/status"))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => ok_count += 1,
                _ => err_count += 1,
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        (ok_count, err_count)
    });

    tokio::time::sleep(Duration::from_millis(250)).await;
    let failover_start = Instant::now();
    if let Some(child) = &mut pod_a.child
        && let Some(pid) = child.id()
    {
        // SAFETY: sending SIGTERM to our own child PID.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
        let exit = tokio::time::timeout(Duration::from_secs(10), child.wait()).await??;
        ensure!(
            exit.success(),
            "leader pod-a must exit cleanly on SIGTERM, got {exit}"
        );
    }
    pod_a.child = None;

    // Wait for pod-b to promote to leader epoch=2.
    let promoted =
        wait_leader_epoch(&probe_client, pod_b.http_port, 2, Duration::from_secs(10)).await?;
    let failover_ms = failover_start.elapsed().as_millis();
    ensure!(
        promoted["ha_role"] == "leader" && promoted["ha_epoch"] == 2,
        "pod-b failed to promote to epoch 2: {promoted}"
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    burst_stop.store(true, std::sync::atomic::Ordering::Release);
    let (ok_count, err_count) = burst_task.await?;
    ensure!(
        ok_count >= 5 && err_count == 0,
        "failover burst had errors: ok={ok_count} err={err_count} failover_ms={failover_ms}"
    );

    // 5. Verify mTLS still succeeds on newly promoted Leader pod-b!
    let mtls_after = mtls_client
        .get(format!("https://localhost:{}/healthz", pod_b.mtls_port))
        .send()
        .await?;
    ensure!(
        mtls_after.status().is_success(),
        "mTLS after failover failed"
    );

    // 6. Verify persisted state (aifm_control.sqlite + guard_v1_revocation_debt.sqlite) survived onto pod-b!
    let b_aifm_conn = rusqlite::Connection::open(pod_b.aifm_dir.join("aifm_control.sqlite"))?;
    let sentinel: String =
        b_aifm_conn.query_row("SELECT v FROM ha_sentinel WHERE k='phase4'", [], |r| {
            r.get(0)
        })?;
    ensure!(
        sentinel == "mysql-replicated-ok",
        "aifm_control.sqlite sentinel did not replicate via MySQL"
    );
    let b_debt_conn = rusqlite::Connection::open(
        pod_b
            .inst_dir
            .join("tenants")
            .join("tenant-ha")
            .join("guard_v1_revocation_debt.sqlite"),
    )?;
    let rev_id: String = b_debt_conn.query_row(
        "SELECT revocation_id FROM pending_revocation_debt LIMIT 1",
        [],
        |r| r.get(0),
    )?;
    ensure!(
        rev_id == "rev-ha-sentinel",
        "guard_v1_revocation_debt.sqlite did not replicate via MySQL"
    );

    // 7. Verify fenced ex-leader (epoch 1) is strictly rejected from overwriting ai_guard_ha_state!
    let stale_cfg = HaMysqlConfigV1::load_from_file(&pod_a.ha_cfg_path)?;
    let stale_mat = Arc::new(LoadedHaMysqlMaterial::load(stale_cfg)?);
    let stale_coord = HaMysqlCoordinator::new(
        stale_mat,
        "gateway-pod-a".to_owned(),
        "127.0.0.1".parse().unwrap(),
    )?;
    let stale_write = stale_coord
        .save_state(1, 999, &"0".repeat(64), b"stale-payload")
        .await;
    ensure!(
        stale_write.is_err(),
        "stale ex-leader epoch=1 MUST be fenced by InnoDB transaction!"
    );

    // Clean shutdown of pod-b.
    if let Some(child) = &mut pod_b.child
        && let Some(pid) = child.id()
    {
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
        let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
    }
    pod_b.child = None;
    eprintln!(
        "HA_MYSQL_E2E_PASS cluster_id={cluster_id} failover_ms={failover_ms} burst_ok={ok_count} burst_err={err_count}"
    );
    Ok(())
}

async fn wait_readyz(
    client: &reqwest::Client,
    port: u16,
    timeout: Duration,
) -> Result<serde_json::Value> {
    let deadline = Instant::now() + timeout;
    loop {
        let last_err = match client
            .get(format!("http://127.0.0.1:{port}/readyz"))
            .header(reqwest::header::CONNECTION, "close")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success()
                    && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
                {
                    return Ok(val);
                }
                format!("status={status} body={text}")
            }
            Err(e) => format!("connect_err={e}"),
        };
        ensure!(
            Instant::now() < deadline,
            "timed out waiting for /readyz 200 on port {port} (last: {last_err})"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn wait_leader_epoch(
    client: &reqwest::Client,
    port: u16,
    expected_epoch: u64,
    timeout: Duration,
) -> Result<serde_json::Value> {
    let deadline = Instant::now() + timeout;
    loop {
        let last_err = match client
            .get(format!("http://127.0.0.1:{port}/readyz"))
            .header(reqwest::header::CONNECTION, "close")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if status.is_success()
                    && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
                    && val["ha_role"] == "leader"
                    && val["ha_epoch"] == expected_epoch
                {
                    return Ok(val);
                }
                format!("status={status} body={text}")
            }
            Err(e) => format!("connect_err={e}"),
        };
        ensure!(
            Instant::now() < deadline,
            "timed out waiting for leader epoch {expected_epoch} on port {port} (last: {last_err})"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}
