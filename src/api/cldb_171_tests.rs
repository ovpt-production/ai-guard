use super::*;
use crate::guard_v1::{
    CONTRACT_V1,
    kill_switch::KillSwitchCoordinator,
    policy::{GuardV1Config, GuardV1TenantConfig},
    wire::GuardRevocationRequestV1,
};
use std::{os::unix::fs::PermissionsExt, sync::Arc};

trait HydrateOutcome {
    fn into_result(self) -> anyhow::Result<()>;
}

impl HydrateOutcome for () {
    fn into_result(self) -> anyhow::Result<()> {
        Ok(())
    }
}

impl HydrateOutcome for anyhow::Result<()> {
    fn into_result(self) -> anyhow::Result<()> {
        self
    }
}

fn build_runtime(tenant: &str) -> GuardV1Runtime {
    let mut cfg = GuardV1Config::default();
    let mut tcfg = GuardV1TenantConfig::default();
    tcfg.runner_token = Some("runner-token-cldb-171-secret-value".to_owned());
    tcfg.viewer_token = Some("viewer-token-cldb-171-secret-value".to_owned());
    cfg.tenants.insert(tenant.to_owned(), tcfg);
    GuardV1Runtime::new(
        cfg,
        &[tenant.to_owned()],
        Arc::new(KillSwitchCoordinator::new()),
    )
    .unwrap()
}

fn make_debt(
    tenant: &str,
    rev_id: &str,
    principal: &str,
    revoked_at_ms: i64,
) -> PendingRevocationDebt {
    let req: GuardRevocationRequestV1 = serde_json::from_value(serde_json::json!({
        "schema_version": CONTRACT_V1,
        "request_id": format!("req-{rev_id}"),
        "revocation_id": rev_id,
        "subject_kind": "principal",
        "subject_key": format!("principal:{principal}"),
        "scope": "global",
        "reason": "emergency_stop_171",
        "revision": 1,
        "actor_id": "sec-admin",
    }))
    .unwrap();
    PendingRevocationDebt {
        tenant_index: 0,
        tenant_id: tenant.to_owned(),
        req,
        request_hash: format!("sha256:{}", "a".repeat(64)),
        revoked_at_ms,
    }
}

#[test]
fn cldb_171_unreadable_or_unwritable_revocation_debt_spool_fails_closed_and_degrades_health() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let spool_path = dir.path().join(REVOCATION_DEBT_SPOOL_FILE);
    let tenant = "t-cldb-171";

    // 1. Register spool dir and enqueue revocation during audit outage -> spool 0600 written.
    let rt1 = build_runtime(tenant);
    HydrateOutcome::into_result(rt1.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir.path().to_path_buf(),
    ))
    .unwrap();
    rt1.enqueue_revocation_debt(make_debt(
        tenant,
        "rev-171-a",
        "alice@cldb171",
        1_700_000_000_000,
    ));
    assert!(
        spool_path.exists(),
        "spool file must be written during outage"
    );
    let mode = std::fs::symlink_metadata(&spool_path)
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);

    // 2. Witness: readable 0600 spool survives cold restart and enforces subject revocation.
    let rt2 = build_runtime(tenant);
    HydrateOutcome::into_result(rt2.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir.path().to_path_buf(),
    ))
    .unwrap();
    assert!(
        rt2.kill_switch()
            .is_subject_revoked(tenant, &["principal:alice@cldb171".to_owned()])
            .is_some(),
        "witness: 0600 spool must restore revocation in KillSwitchCoordinator after restart"
    );

    // 3. Case (a): existing spool has forbidden mode 0640 -> cold restart MUST fail closed!
    std::fs::set_permissions(&spool_path, std::fs::Permissions::from_mode(0o640)).unwrap();
    let rt3 = build_runtime(tenant);
    let restart_res = HydrateOutcome::into_result(rt3.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir.path().to_path_buf(),
    ));
    assert!(
        restart_res.is_err(),
        "CLDB-171: redemarrage accepte silencieusement quand guard_v1_revocation_debt.sqlite est illisible (mode 0640)"
    );

    // 4. Case (b): spool cannot be written (0644 corrupt file) -> enqueue MUST mark revocation_debt_saturated!
    let dir2 = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir2.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let spool2 = dir2.path().join(REVOCATION_DEBT_SPOOL_FILE);
    let rt4 = build_runtime(tenant);
    HydrateOutcome::into_result(rt4.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir2.path().to_path_buf(),
    ))
    .unwrap();
    std::fs::write(&spool2, b"corrupt").unwrap();
    std::fs::set_permissions(&spool2, std::fs::Permissions::from_mode(0o644)).unwrap();

    rt4.enqueue_revocation_debt(make_debt(
        tenant,
        "rev-171-b",
        "bob@cldb171",
        1_700_000_001_000,
    ));
    let drained = rt4.take_revocation_debt_for_tenant(tenant);
    assert_eq!(drained.len(), 1);
    assert!(
        rt4.has_pending_revocation_debt(tenant),
        "CLDB-171: echec d'ecriture du spool ne marque pas revocation_debt_saturated (sante resterait healthy)"
    );
}

#[test]
fn cldb_171_corrupt_json_symlink_and_corrupt_0600_spool_fail_closed() {
    let tenant = "t-cldb-171-edge";

    // Bypass 1: valid 0600 SQLite spool containing a corrupted request_json row MUST fail closed!
    let dir_json = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir_json.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    {
        let conn = open_revocation_debt_spool(dir_json.path()).unwrap();
        conn.execute(
            "INSERT INTO pending_revocation_debt (tenant_id, revocation_id, request_json, request_hash, revoked_at_ms)
             VALUES (?1, 'rev-corrupt', '{not-valid-json', 'sha256:00', 1700000000000)",
            rusqlite::params![tenant],
        )
        .unwrap();
    }
    let rt_json = build_runtime(tenant);
    let res_json = HydrateOutcome::into_result(rt_json.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir_json.path().to_path_buf(),
    ));
    assert!(
        res_json.is_err(),
        "CLDB-171: une ligne JSON corrompue dans un spool 0600 valide ne doit pas etre ignoree en silence"
    );

    // Bypass 2a: symlinked spool file at cold restart MUST fail closed without modifying target.
    let dir_sym = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir_sym.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let victim = dir_sym.path().join("victim.txt");
    std::fs::write(&victim, "intact").unwrap();
    std::fs::set_permissions(&victim, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::os::unix::fs::symlink(&victim, dir_sym.path().join(REVOCATION_DEBT_SPOOL_FILE)).unwrap();
    let rt_sym = build_runtime(tenant);
    assert!(
        HydrateOutcome::into_result(rt_sym.hydrate_revocation_debt_spool(
            0,
            tenant,
            dir_sym.path().to_path_buf(),
        ))
        .is_err()
    );
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "intact");

    // Bypass 2b: corrupt 0600 file (not valid SQLite) during enqueue MUST still mark saturated.
    let dir_corrupt = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir_corrupt.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let rt_c = build_runtime(tenant);
    HydrateOutcome::into_result(rt_c.hydrate_revocation_debt_spool(
        0,
        tenant,
        dir_corrupt.path().to_path_buf(),
    ))
    .unwrap();
    let bad_spool = dir_corrupt.path().join(REVOCATION_DEBT_SPOOL_FILE);
    std::fs::write(&bad_spool, b"not a sqlite file").unwrap();
    std::fs::set_permissions(&bad_spool, std::fs::Permissions::from_mode(0o600)).unwrap();
    rt_c.enqueue_revocation_debt(make_debt(
        tenant,
        "rev-171-c",
        "carol@cldb171",
        1_700_000_002_000,
    ));
    let _ = rt_c.take_revocation_debt_for_tenant(tenant);
    assert!(
        rt_c.has_pending_revocation_debt(tenant),
        "CLDB-171: un fichier spool 0600 corrompu doit marquer revocation_debt_saturated"
    );
}
