use super::*;
use crate::persistent_session::{
    PERSISTENT_SESSION_SCHEMA_V1, PersistentContainerHardeningV1, PersistentEgressModeV1,
    PersistentSessionQuotaV1, PersistentSessionRecordV1, PersistentSessionStateV1,
};
use std::os::unix::fs::PermissionsExt;
use tempfile::TempDir;

const TENANT_ID: &str = "tenant-frais2";
const LEGACY_SHA256_FILENAME: &str = "tenant-f8a60e45daf088e2b9194edd941a51d7.sqlite";
const CANONICAL_HMAC_FILENAME: &str = "tenant-e22df64508b45fd315d4ce1e350a6fb6.sqlite";

fn sample_record(tag: &str, now_ms: i64) -> PersistentSessionRecordV1 {
    let session_id = Uuid::new_v4();
    PersistentSessionRecordV1 {
        schema_version: PERSISTENT_SESSION_SCHEMA_V1.to_owned(),
        session_id,
        tenant_id: TENANT_ID.to_owned(),
        owner_principal_id: format!("user:{tag}"),
        mission_id: None,
        image_ref: "agentsandbox-worker:local".to_owned(),
        container_name: format!(
            "aig-ps-frais2-{tag}-{}",
            &session_id.simple().to_string()[..8]
        ),
        workspace_volume: format!(
            "aig-ps-frais2-{tag}-{}-work",
            &session_id.simple().to_string()[..8]
        ),
        state: PersistentSessionStateV1::Running,
        hardening: PersistentContainerHardeningV1::default(),
        egress: PersistentEgressModeV1::None,
        created_at_ms: now_ms,
        last_activity_at_ms: now_ms,
        expires_at_ms: now_ms + 3_600_000,
        idle_timeout_secs: 600,
        exec_count: 0,
        checkpoint_count: 0,
        termination_reason: None,
        terminated_at_ms: None,
    }
}

#[test]
fn cldb_176_migrates_legacy_sha256_tenant_store_and_preserves_uncheckpointed_wal() {
    // Verify the canonical filename literal matches the current HMAC-SHA256 formula.
    assert_eq!(
        PersistentSessionStore::tenant_db_filename(TENANT_ID),
        CANONICAL_HMAC_FILENAME
    );

    let src_dir = TempDir::new().unwrap();
    let rec1 = sample_record("base", 1_700_000_000_000);
    let rec2 = sample_record("wal", 1_700_000_010_000);

    // 1. Persist rec1 in the main DB file and close cleanly.
    {
        let store = PersistentSessionStore::open(src_dir.path()).unwrap();
        store
            .reserve_and_insert(&rec1, PersistentSessionQuotaV1::default())
            .unwrap();
    }

    // 2. Reopen, disable auto-checkpoint, insert rec2 ONLY into the WAL sidecar,
    //    and snapshot main + WAL into a fresh directory under the v1.0.0/v26.12.21.0
    //    SHA-256 filename (simulating an upgrade after an uncheckpointed write).
    let dst_dir = TempDir::new().unwrap();
    let dst_tenants = dst_dir.path().join("tenants");
    std::fs::create_dir_all(&dst_tenants).unwrap();
    std::fs::set_permissions(dst_dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&dst_tenants, std::fs::Permissions::from_mode(0o700)).unwrap();

    let legacy_db = dst_tenants.join(LEGACY_SHA256_FILENAME);
    let legacy_wal = PathBuf::from(format!("{}-wal", legacy_db.display()));
    {
        let store = PersistentSessionStore::open(src_dir.path()).unwrap();
        {
            let guard = store.tenant_stores.lock().unwrap();
            let tstore = guard.get(TENANT_ID).unwrap();
            let conn = tstore.conn.lock().unwrap();
            conn.execute_batch("PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
        }
        store
            .reserve_and_insert(&rec2, PersistentSessionQuotaV1::default())
            .unwrap();

        let src_db = src_dir.path().join("tenants").join(CANONICAL_HMAC_FILENAME);
        let src_wal = PathBuf::from(format!("{}-wal", src_db.display()));
        assert!(
            std::fs::metadata(&src_wal)
                .map(|m| m.len() > 0)
                .unwrap_or(false),
            "test precondition: WAL file must contain uncheckpointed frames for rec2"
        );
        std::fs::copy(&src_db, &legacy_db).unwrap();
        std::fs::copy(&src_wal, &legacy_wal).unwrap();
        std::fs::set_permissions(&legacy_db, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&legacy_wal, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    // 3. Opening the upgraded store must accept and migrate the legacy SHA-256 file.
    let migrated = PersistentSessionStore::open(dst_dir.path()).expect(
        "after upgrade, legacy SHA-256 tenant store must migrate instead of bricking startup",
    );
    let sessions = migrated.list_sessions_for_tenant(TENANT_ID).unwrap();
    assert_eq!(
        sessions.len(),
        2,
        "both base and uncheckpointed WAL sessions must survive legacy rename"
    );
    assert!(sessions.iter().any(|s| s.session_id == rec1.session_id));
    assert!(
        sessions.iter().any(|s| s.session_id == rec2.session_id),
        "WAL transaction rec2 was lost during legacy rename (WAL must be checkpointed BEFORE rename)"
    );

    let canonical_db = dst_tenants.join(CANONICAL_HMAC_FILENAME);
    assert!(
        canonical_db.is_file(),
        "canonical HMAC tenant store file must exist after migration"
    );
    assert!(
        !legacy_db.exists() && !legacy_wal.exists(),
        "legacy SHA-256 tenant store and its WAL sidecar must be removed after migration"
    );
    let events = migrated.list_audit_events_for_tenant(TENANT_ID).unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.event_kind == "tenant_store_migrated"
                && e.detail.contains(LEGACY_SHA256_FILENAME)),
        "migration must be recorded in the tenant's chained audit trail"
    );
    migrated.verify_audit_chain_for_tenant(TENANT_ID).unwrap();
    drop(migrated);

    // 4. Reopening a second time succeeds cleanly on the migrated canonical file.
    let reopened = PersistentSessionStore::open(dst_dir.path()).unwrap();
    assert_eq!(
        reopened.list_sessions_for_tenant(TENANT_ID).unwrap().len(),
        2
    );
}

#[test]
fn cldb_176_refuses_when_both_legacy_and_canonical_exist_or_filename_unknown() {
    // Case A: BOTH legacy and canonical files exist for the same tenant -> refuse fail-closed.
    let dir_both = TempDir::new().unwrap();
    let rec = sample_record("dual", 1_700_000_000_000);
    {
        let store = PersistentSessionStore::open(dir_both.path()).unwrap();
        store
            .reserve_and_insert(&rec, PersistentSessionQuotaV1::default())
            .unwrap();
    }
    let tenants = dir_both.path().join("tenants");
    let canonical = tenants.join(CANONICAL_HMAC_FILENAME);
    let legacy = tenants.join(LEGACY_SHA256_FILENAME);
    std::fs::copy(&canonical, &legacy).unwrap();
    std::fs::set_permissions(&legacy, std::fs::Permissions::from_mode(0o600)).unwrap();

    let dual_res = PersistentSessionStore::open(dir_both.path());
    assert!(
        dual_res.is_err(),
        "store must fail closed when both legacy and canonical files exist for the same tenant"
    );
    assert!(
        canonical.is_file() && legacy.is_file(),
        "refusal on dual files must not delete or overwrite either file"
    );

    // Case B: Unknown filename (neither canonical HMAC nor legacy SHA-256) -> refuse fail-closed.
    let dir_bad = TempDir::new().unwrap();
    {
        let store = PersistentSessionStore::open(dir_bad.path()).unwrap();
        store
            .reserve_and_insert(&rec, PersistentSessionQuotaV1::default())
            .unwrap();
    }
    let bad_tenants = dir_bad.path().join("tenants");
    let bad_src = bad_tenants.join(CANONICAL_HMAC_FILENAME);
    let bad_dst = bad_tenants.join("tenant-00000000000000000000000000000000.sqlite");
    std::fs::rename(&bad_src, &bad_dst).unwrap();
    let _ = std::fs::remove_file(format!("{}-wal", bad_src.display()));
    let _ = std::fs::remove_file(format!("{}-shm", bad_src.display()));

    assert!(
        PersistentSessionStore::open(dir_bad.path()).is_err(),
        "unknown tenant filename must still be rejected fail-closed"
    );

    // Case C: Orphan canonical -wal sidecar alongside legacy file -> refuse fail-closed.
    let dir_wal = TempDir::new().unwrap();
    {
        let store = PersistentSessionStore::open(dir_wal.path()).unwrap();
        store
            .reserve_and_insert(&rec, PersistentSessionQuotaV1::default())
            .unwrap();
    }
    let wal_tenants = dir_wal.path().join("tenants");
    let wal_canonical = wal_tenants.join(CANONICAL_HMAC_FILENAME);
    let wal_legacy = wal_tenants.join(LEGACY_SHA256_FILENAME);
    std::fs::rename(&wal_canonical, &wal_legacy).unwrap();
    let _ = std::fs::remove_file(format!("{}-wal", wal_canonical.display()));
    let _ = std::fs::remove_file(format!("{}-shm", wal_canonical.display()));
    let orphan_wal = PathBuf::from(format!("{}-wal", wal_canonical.display()));
    std::fs::write(&orphan_wal, b"orphan-wal-sidecar").unwrap();
    std::fs::set_permissions(&orphan_wal, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(
        PersistentSessionStore::open(dir_wal.path()).is_err(),
        "orphan canonical -wal sidecar must be rejected fail-closed before rename"
    );
}

#[test]
fn cldb_176_refuses_migration_without_deleting_wal_when_checkpoint_is_busy() {
    let src_dir = TempDir::new().unwrap();
    let rec1 = sample_record("busy-base", 1_700_000_000_000);
    let rec2 = sample_record("busy-wal", 1_700_000_010_000);
    {
        let store = PersistentSessionStore::open(src_dir.path()).unwrap();
        store
            .reserve_and_insert(&rec1, PersistentSessionQuotaV1::default())
            .unwrap();
    }

    let dst_dir = TempDir::new().unwrap();
    let dst_tenants = dst_dir.path().join("tenants");
    std::fs::create_dir_all(&dst_tenants).unwrap();
    std::fs::set_permissions(dst_dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&dst_tenants, std::fs::Permissions::from_mode(0o700)).unwrap();

    let legacy_db = dst_tenants.join(LEGACY_SHA256_FILENAME);
    let legacy_wal = PathBuf::from(format!("{}-wal", legacy_db.display()));
    {
        let store = PersistentSessionStore::open(src_dir.path()).unwrap();
        {
            let guard = store.tenant_stores.lock().unwrap();
            let tstore = guard.get(TENANT_ID).unwrap();
            let conn = tstore.conn.lock().unwrap();
            conn.execute_batch("PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
        }
        store
            .reserve_and_insert(&rec2, PersistentSessionQuotaV1::default())
            .unwrap();
        let src_db = src_dir.path().join("tenants").join(CANONICAL_HMAC_FILENAME);
        let src_wal = PathBuf::from(format!("{}-wal", src_db.display()));
        std::fs::copy(&src_db, &legacy_db).unwrap();
        std::fs::copy(&src_wal, &legacy_wal).unwrap();
        std::fs::set_permissions(&legacy_db, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&legacy_wal, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    // Hold an active WAL read snapshot so PRAGMA wal_checkpoint(TRUNCATE) reports busy != 0.
    let reader = rusqlite::Connection::open(&legacy_db).unwrap();
    reader
        .execute_batch("BEGIN DEFERRED; SELECT COUNT(*) FROM persistent_sessions;")
        .unwrap();

    let busy_err = PersistentSessionStore::open(dst_dir.path())
        .err()
        .expect("migration must refuse while a concurrent reader blocks WAL checkpoint");
    assert!(
        busy_err.to_string().contains("WAL checkpoint busy"),
        "expected WAL checkpoint busy error, got: {busy_err}"
    );
    assert!(
        legacy_db.is_file() && legacy_wal.is_file(),
        "refused busy migration must preserve legacy db and its uncheckpointed WAL"
    );
    assert!(
        !dst_tenants.join(CANONICAL_HMAC_FILENAME).exists(),
        "refused busy migration must not publish canonical db without checkpointing WAL"
    );

    reader.execute_batch("ROLLBACK;").unwrap();
    drop(reader);

    let pre_conn = rusqlite::Connection::open(&legacy_db).unwrap();
    let false_migrated: i64 = pre_conn
        .query_row(
            "SELECT COUNT(*) FROM persistent_session_audit WHERE event_kind = 'tenant_store_migrated'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        false_migrated, 0,
        "refused busy migration must not write a false tenant_store_migrated audit event"
    );
    drop(pre_conn);

    // Once the reader finishes, migration succeeds and preserves rec2 from WAL.
    let migrated = PersistentSessionStore::open(dst_dir.path())
        .expect("migration must succeed after WAL reader releases");
    let sessions = migrated.list_sessions_for_tenant(TENANT_ID).unwrap();
    assert_eq!(sessions.len(), 2);
    assert!(sessions.iter().any(|s| s.session_id == rec2.session_id));
    let migrated_events = migrated
        .list_audit_events_for_tenant(TENANT_ID)
        .unwrap()
        .into_iter()
        .filter(|e| e.event_kind == "tenant_store_migrated")
        .count();
    assert_eq!(
        migrated_events, 1,
        "exactly one tenant_store_migrated event must be recorded after successful rename"
    );
    migrated.verify_audit_chain_for_tenant(TENANT_ID).unwrap();
}
