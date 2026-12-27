//! CLDUT-048 : validation en mémoire de la configuration de passerelle (`src/gateway_config.rs`) —
//! registres de tenants fermés, profils SQLite/MySQL, refus des schémas/comptes partagés,
//! bornes globales et politiques incompatibles, et séparation stricte des identifiants techniques.
use super::*;
use serde_json::json;

fn tenant_sqlite(id: &str, path: PathBuf, runner: &str, viewer: &str) -> ConfiguredTenant {
    ConfiguredTenant {
        tenant_id: id.into(),
        storage: ConfiguredStorage::Sqlite(path),
        technical: Some(TechnicalTokens {
            runner_token_file: PathBuf::from("runner"),
            viewer_token_file: PathBuf::from("viewer"),
            runner_token: runner.into(),
            viewer_token: viewer.into(),
        }),
        worker_quota: agentsandbox::control::QuotaPolicyV1::default(),
        audit_capacity_policy: None,
        workload_audit_policy: None,
        relay_retention_policy: None,
        egress_policy: None,
        source16_egress_limits: None,
        held_create_policy: None,
        session_reservation_policy: None,
        session_recovery_policy: None,
        session_control_recovery_policy: None,
        session_effect_policy: None,
    }
}

#[test]
fn cldut_048_load_registry_bytes_refuse_configurations_dangereuses_et_ambigues() {
    let dir = tempfile::tempdir().unwrap();
    let reg_path = dir.path().join("tenants.json");
    let abs_sqlite = dir.path().join("abs.sqlite");

    // Nominal non-owned : chemin absolu et relatif résolus, jetons distincts chargés en mémoire.
    let doc_ok = json!({
        "version": 1,
        "tenants": [{
            "tenant_id": "tenant-a",
            "data": abs_sqlite.to_str().unwrap(),
            "runner_token_file": "run-a",
            "viewer_token_file": "view-a"
        }]
    });
    let mut seq = ["val-run-a", "val-view-a"].into_iter();
    let charges = load_registry_bytes(&reg_path, doc_ok.to_string().as_bytes(), false, |_| {
        Ok(seq.next().unwrap().to_owned())
    })
    .unwrap();
    assert_eq!(charges.len(), 1);
    assert!(!charges[0].storage.is_owned_mysql());
    assert_eq!(
        charges[0].storage.sqlite_path().unwrap(),
        abs_sqlite.as_path()
    );
    assert!(charges[0].technical().is_ok());

    // Mode owned_sources : aucun jeton technique accepté, source16_egress_limits autorisé sur SQLite.
    let doc_owned_ok = json!({
        "version": 1,
        "tenants": [{
            "tenant_id": "tenant-a",
            "data": "a.sqlite",
            "source16_egress_limits": {
                "max_open_flows": 16,
                "max_retained_flows": 32
            }
        }]
    });
    let charges_owned =
        load_registry_bytes(&reg_path, doc_owned_ok.to_string().as_bytes(), true, |_| {
            unreachable!("aucun jeton lu en mode owned")
        })
        .unwrap();
    assert!(charges_owned[0].technical.is_none());
    assert!(charges_owned[0].technical().is_err());
    assert!(charges_owned[0].source16_egress_limits.is_some());

    let err_owned_cred =
        load_registry_bytes(&reg_path, doc_ok.to_string().as_bytes(), true, |_| {
            Ok("unused".into())
        })
        .err()
        .expect("jetons techniques refusés en mode owned");
    assert!(err_owned_cred.is::<OwnedTechnicalCredentialRefused>());

    // Mode legacy sans paire complète runner + viewer : refusé.
    let doc_sans_jeton = json!({
        "version": 1,
        "tenants": [{"tenant_id": "tenant-a", "data": "a.sqlite"}]
    });
    assert!(
        load_registry_bytes(
            &reg_path,
            doc_sans_jeton.to_string().as_bytes(),
            false,
            |_| { Ok("v".into()) }
        )
        .is_err()
    );

    // Même secret partagé entre runner et viewer : refusé.
    assert!(
        load_registry_bytes(&reg_path, doc_ok.to_string().as_bytes(), false, |_| {
            Ok("val-identique".into())
        })
        .is_err()
    );

    // Tenants dupliqués ou tenant_id invalide : refusés.
    let doc_dup = json!({
        "version": 1,
        "tenants": [
            {"tenant_id": "tenant-a", "data": "a.sqlite"},
            {"tenant_id": "tenant-a", "data": "b.sqlite"}
        ]
    });
    assert!(
        load_registry_bytes(&reg_path, doc_dup.to_string().as_bytes(), true, |_| {
            Ok("x".into())
        })
        .is_err()
    );
    let doc_bad_id = json!({
        "version": 1,
        "tenants": [{"tenant_id": "BAD TENANT", "data": "a.sqlite"}]
    });
    assert!(
        load_registry_bytes(&reg_path, doc_bad_id.to_string().as_bytes(), true, |_| {
            Ok("x".into())
        })
        .is_err()
    );

    // Quota workers hors borne : erreur typée InvalidWorkerQuota.
    let mut q_val = serde_json::to_value(agentsandbox::control::QuotaPolicyV1::default()).unwrap();
    q_val["max_active_workers"] = json!(101);
    let doc_quota = json!({
        "version": 1,
        "tenants": [{
            "tenant_id": "tenant-a",
            "data": "a.sqlite",
            "worker_quota": q_val
        }]
    });
    let err_quota = load_registry_bytes(&reg_path, doc_quota.to_string().as_bytes(), true, |_| {
        Ok("x".into())
    })
    .err()
    .unwrap();
    assert!(err_quota.is::<InvalidWorkerQuota>());
    assert!(!InvalidWorkerQuota.to_string().is_empty());
    assert!(!OwnedTechnicalCredentialRefused.to_string().is_empty());

    // Source16 egress limits interdit hors mode owned_sources.
    let doc_s16 = json!({
        "version": 1,
        "tenants": [{
            "tenant_id": "tenant-a",
            "data": "a.sqlite",
            "runner_token_file": "r",
            "viewer_token_file": "v",
            "source16_egress_limits": {
                "max_open_flows": 16,
                "max_retained_flows": 32
            }
        }]
    });
    assert!(
        load_registry_bytes(&reg_path, doc_s16.to_string().as_bytes(), false, |_| {
            Ok("x".into())
        })
        .is_err()
    );

    // Chemin de référence vide refusé.
    let doc_vide = json!({
        "version": 1,
        "tenants": [{
            "tenant_id": "tenant-a",
            "data": "a.sqlite",
            "runner_token_file": "",
            "viewer_token_file": "v"
        }]
    });
    assert!(
        load_registry_bytes(&reg_path, doc_vide.to_string().as_bytes(), false, |_| {
            Ok("x".into())
        })
        .is_err()
    );
}

#[test]
fn cldut_048_validate_policies_for_et_storage_sqlite_bornes_exactes() {
    let dir = tempfile::tempdir().unwrap();
    let p_a = dir.path().join("a.sqlite");
    let p_b = dir.path().join("b.sqlite");
    let make_a = || tenant_sqlite("tenant-a", p_a.clone(), "run-a", "view-a");
    let make_b = || tenant_sqlite("tenant-b", p_b.clone(), "run-b", "view-b");

    // Comparaison de cible SQLite.
    assert!(
        make_a()
            .storage
            .same_target(&ConfiguredStorage::Sqlite(p_a.clone()))
            .unwrap()
    );
    assert!(
        !make_a()
            .storage
            .same_target(&ConfiguredStorage::Sqlite(p_b.clone()))
            .unwrap()
    );

    // Bornes max_events et physical_bytes.
    let min_bytes = agentsandbox::audit::DEFAULT_PHYSICAL_BYTES;
    let max_bytes = agentsandbox::audit::MAX_SQLITE_PHYSICAL_BYTES;
    assert!(validate_policies_for(&[make_a(), make_b()], 1, min_bytes).is_ok());
    assert!(validate_policies_for(&[make_a()], 1_000_000, max_bytes).is_ok());
    assert!(validate_policies_for(&[make_a()], 0, min_bytes).is_err());
    assert!(validate_policies_for(&[make_a()], 1_000_001, min_bytes).is_err());
    assert!(validate_policies_for(&[make_a()], 100, min_bytes - 1).is_err());
    assert!(validate_policies_for(&[make_a()], 100, max_bytes + 1).is_err());

    // Validation des sous-politiques optionnelles sur SQLite.
    let mut t_complet = make_a();
    let cap = agentsandbox::audit::AuditCapacityPolicyV1::resolved_for(1_000, min_bytes);
    t_complet.workload_audit_policy = Some(
        agentsandbox::audit::WorkloadAuditPolicyV1::resolved_for(1_000, min_bytes, &cap),
    );
    t_complet.audit_capacity_policy = Some(cap);
    t_complet.relay_retention_policy = Some(agentsandbox::relay::RelayRetentionPolicyV1::default());
    assert!(validate_policies_for(&[t_complet], 1_000, min_bytes).is_ok());

    // Collision de crédentiel entre deux tenants : refusée.
    let t_dup_cred = tenant_sqlite("tenant-b", p_b.clone(), "run-a", "view-b");
    assert!(validate_policies_for(&[make_a(), t_dup_cred], 100, min_bytes).is_err());

    // Identifiant de tenant invalide : refusé.
    let t_bad_id = tenant_sqlite("BAD ID", p_a.clone(), "run-c", "view-c");
    assert!(validate_policies_for(&[t_bad_id], 100, min_bytes).is_err());

    // Quota workers invalide : refusé avec InvalidWorkerQuota.
    let mut t_bad_q = make_a();
    t_bad_q.worker_quota.max_active_workers = 101;
    assert!(
        validate_policies_for(&[t_bad_q], 100, min_bytes)
            .unwrap_err()
            .is::<InvalidWorkerQuota>()
    );
}

#[cfg(feature = "mysql-storage")]
#[test]
fn cldut_048_mysql_profils_refusent_partage_schema_compte_et_mismatch_owned() {
    let ns = uuid::Uuid::parse_str("11111111-2222-4333-8444-5555555555aa").unwrap();
    let srv = uuid::Uuid::parse_str("22222222-3333-4444-8555-666666666666").unwrap();
    let op = uuid::Uuid::parse_str("33333333-4444-4555-8666-777777777777").unwrap();
    let inst = uuid::Uuid::parse_str("44444444-5555-4666-8777-888888888888").unwrap();
    let src = uuid::Uuid::parse_str("55555555-6666-4777-8888-999999999999").unwrap();
    let autre_id = uuid::Uuid::parse_str("66666666-7777-4888-8999-aaaaaaaaaaaa").unwrap();

    let owned = MySqlOwnedSourceFiles {
        schema_version: agentsandbox::diagnostics::gateway_files::MySqlOwnedSchemaVersion::V15,
        server_uuid: srv,
        operation_id: op,
        installation_id: inst,
        source_id: src,
    };
    let target = MysqlTarget {
        host: "db.internal.example".into(),
        port: 3306,
        database: "aiguard_a".into(),
        username: "gw_a".into(),
        namespace: ns,
        password: "pw-placeholder-value".into(),
        ca_pem: b"ca".to_vec(),
        client_identity: Some((b"cert".to_vec(), b"key".to_vec())),
        owned_source: Some(owned),
    };

    // Debug ne doit jamais exposer le mot de passe ni la clé client.
    let dbg = format!("{target:?}");
    assert!(!dbg.contains("pw-placeholder-value"));
    assert_eq!(target.endpoint().port, 3306);
    assert!(target.credentials().client_identity.is_some());

    let storage_mysql = ConfiguredStorage::Mysql(Box::new(target.clone()));
    assert!(storage_mysql.is_owned_mysql());
    assert!(storage_mysql.sqlite_path().is_err());
    assert!(storage_mysql.same_target(&storage_mysql).unwrap());
    assert!(
        !storage_mysql
            .same_target(&ConfiguredStorage::Sqlite(PathBuf::from("/tmp/a.sqlite")))
            .unwrap()
    );
    // Chaque champ de same_target discrimine la cible.
    for idx in 0..9 {
        let mut diff = target.clone();
        match idx {
            0 => diff.host = "autre.internal".into(),
            1 => diff.port = 3307,
            2 => diff.database = "autre_db".into(),
            3 => diff.username = "autre_user".into(),
            4 => diff.namespace = autre_id,
            5 => diff.password = "autre-pw".into(),
            6 => diff.ca_pem = b"autre-ca".to_vec(),
            7 => diff.client_identity = None,
            _ => diff.owned_source = None,
        }
        assert!(!target.same_target(&diff), "champ {idx}");
    }

    // Validation de MysqlOwnedPreparationRequest : chaque champ discriminé + absence d'owned_source.
    let req = target.owned_source_request("tenant-a").unwrap();
    assert!(target.validate_owned_source_request(&req).is_ok());
    for idx in 0..6 {
        let mut req_bad = target.owned_source_request("tenant-a").unwrap();
        match idx {
            0 => req_bad.namespace_id = autre_id,
            1 => req_bad.schema_version = 14,
            2 => req_bad.server_uuid = autre_id,
            3 => req_bad.operation_id = autre_id,
            4 => req_bad.installation_id = autre_id,
            _ => req_bad.source_id = autre_id,
        }
        assert_eq!(
            target
                .validate_owned_source_request(&req_bad)
                .unwrap_err()
                .downcast_ref::<MysqlPreparationProfileRefusal>(),
            Some(&MysqlPreparationProfileRefusal::OwnedSourceMismatch),
            "champ req {idx}"
        );
    }
    let mut target_unowned = target.clone();
    target_unowned.owned_source = None;
    assert!(!ConfiguredStorage::Mysql(Box::new(target_unowned.clone())).is_owned_mysql());
    assert_eq!(
        target_unowned
            .validate_owned_source_request(&req)
            .unwrap_err()
            .downcast_ref::<MysqlPreparationProfileRefusal>(),
        Some(&MysqlPreparationProfileRefusal::OwnedSourceRequired)
    );

    // Tenant MySQL sans politique réservée SQLite : accepté ; avec politique SQLite : refusé.
    let mut tenant_mysql_ok = tenant_sqlite("tenant-a", PathBuf::from("unused"), "r", "v");
    tenant_mysql_ok.storage = storage_mysql.clone();
    tenant_mysql_ok.technical = None;
    assert!(
        validate_policies_for(
            &[tenant_mysql_ok],
            100,
            agentsandbox::audit::DEFAULT_PHYSICAL_BYTES
        )
        .is_ok()
    );
    let mut tenant_mysql_ko = tenant_sqlite("tenant-a", PathBuf::from("unused"), "r", "v");
    tenant_mysql_ko.storage = storage_mysql;
    tenant_mysql_ko.technical = None;
    tenant_mysql_ko.relay_retention_policy =
        Some(agentsandbox::relay::RelayRetentionPolicyV1::default());
    assert!(
        validate_policies_for(
            &[tenant_mysql_ko],
            100,
            agentsandbox::audit::DEFAULT_PHYSICAL_BYTES
        )
        .is_err()
    );

    // mysql_registry_profiles & mysql_gateway_profiles : schéma partagé (casse hôte ignorée) et utilisateur partagé refusés.
    let make_mysql_entry = |tid: &str, host: &str, db: &str, user: &str| {
        json!({
            "tenant_id": tid,
            "storage": {
                "backend": "mysql",
                "host": host,
                "port": 3306,
                "database": db,
                "username": user,
                "namespace": ns.to_string(),
                "password_file": "pw",
                "ca_file": "ca.pem",
                "authentication": {"mode": "password"}
            }
        })
    };
    let shared_schema = decode_tenant_registry(
        json!({
            "version": 1,
            "tenants": [
                make_mysql_entry("tenant-a", "DB.INTERNAL", "shared_db", "user_a"),
                make_mysql_entry("tenant-b", "db.internal", "shared_db", "user_b")
            ]
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    assert_eq!(
        mysql_registry_profiles(&shared_schema)
            .err()
            .unwrap()
            .downcast_ref::<MysqlPreparationProfileRefusal>(),
        Some(&MysqlPreparationProfileRefusal::SharedSchema)
    );

    let shared_user = decode_tenant_registry(
        json!({
            "version": 1,
            "tenants": [
                make_mysql_entry("tenant-a", "DB.INTERNAL", "db_a", "same_user"),
                make_mysql_entry("tenant-b", "db.internal", "db_b", "same_user")
            ]
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    assert!(mysql_registry_profiles(&shared_user).is_ok());
    assert_eq!(
        mysql_gateway_profiles(&shared_user)
            .err()
            .unwrap()
            .downcast_ref::<MysqlPreparationProfileRefusal>(),
        Some(&MysqlPreparationProfileRefusal::SharedGatewayUser)
    );

    // Affichage des variantes d'erreur MySQL.
    for variant in [
        MysqlPreparationProfileRefusal::SharedSchema,
        MysqlPreparationProfileRefusal::SharedUser,
        MysqlPreparationProfileRefusal::SharedGatewayUser,
        MysqlPreparationProfileRefusal::TargetMismatch,
        MysqlPreparationProfileRefusal::OwnedSourceMismatch,
        MysqlPreparationProfileRefusal::OwnedSourceRequired,
    ] {
        assert!(!variant.to_string().is_empty());
    }
    assert!(!MysqlOwnedSourceDescriptorRequired.to_string().is_empty());
}
