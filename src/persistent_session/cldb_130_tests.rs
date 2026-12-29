//! CLDB-130: operator allowlists for GuardPort credential volumes and isolated
//! internal networks must isolate tenants (`TENANT=NAME`) so tenant-b cannot
//! mount tenant-a secrets or join tenant-a internal networks, while preserving
//! bare names for single-tenant callers (zero control_fs / zero DYLD).
use super::*;
use crate::persistent_session::runtime::RawExecOutput;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct RecordingRuntime {
    started: Mutex<Vec<(String, Option<String>, PersistentEgressModeV1)>>,
}

impl PersistentContainerRuntime for RecordingRuntime {
    fn create_volume(
        &self,
        _: &str,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn verify_internal_network(&self, _: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn start_container(
        &self,
        _: &str,
        _: &str,
        req: &PersistentSessionCreateRequestV1,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.started.lock().unwrap().push((
            req.tenant_id.clone(),
            req.guard_creds_volume.clone(),
            req.egress.clone(),
        ));
        Ok(())
    }
    fn exec_in_container(
        &self,
        _: &str,
        _: u32,
        _: u32,
        _: &[String],
        _: &str,
        _: u64,
    ) -> Result<RawExecOutput, PersistentSessionError> {
        unreachable!("no exec in CLDB-130")
    }
    fn snapshot_workspace(
        &self,
        _: &str,
        _: u32,
        _: u32,
        _: &std::path::Path,
    ) -> Result<(String, u64), PersistentSessionError> {
        unreachable!("no snapshot in CLDB-130")
    }
    fn is_container_running(&self, _: &str) -> Result<bool, PersistentSessionError> {
        Ok(true)
    }
    fn container_exists(&self, _: &str) -> Result<bool, PersistentSessionError> {
        Ok(false)
    }
    fn force_remove_container(&self, _: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn remove_volume(&self, _: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
}

fn req_for(tenant: &str, vol: Option<&str>, net: Option<&str>) -> PersistentSessionCreateRequestV1 {
    let egress = match net {
        Some(n) => PersistentEgressModeV1::ControlledInternal {
            network_name: n.to_owned(),
            public_ca_volume: None,
            egress_proxy_url: None,
        },
        None => PersistentEgressModeV1::None,
    };
    PersistentSessionCreateRequestV1 {
        tenant_id: tenant.to_owned(),
        owner_principal_id: format!("member-{tenant}"),
        mission_id: None,
        image_ref: "worker:test".to_owned(),
        hardening: PersistentContainerHardeningV1::default(),
        egress,
        absolute_ttl_secs: 3600,
        idle_timeout_secs: 1800,
        env: BTreeMap::new(),
        guard_creds_volume: vol.map(str::to_owned),
    }
}

#[test]
fn cldb_130_chaque_volume_et_chaque_reseau_reste_a_son_tenant() {
    let dir = tempfile::tempdir().unwrap();
    let rt = Arc::new(RecordingRuntime::default());
    let policy = PersistentSessionPolicyV1 {
        allowed_guard_creds_volumes: BTreeSet::from(["tenant-a=guard-creds-a".to_owned()]),
        allowed_public_ca_volumes: BTreeSet::new(),
        allowed_internal_networks: BTreeSet::from([
            "tenant-a=net-a".to_owned(),
            "tenant-a=net-shared".to_owned(),
            "tenant-b=net-shared".to_owned(),
        ]),
        allowed_egress_proxy_urls: BTreeSet::new(),
    };
    let mgr = PersistentSessionManager::open_with_config(
        dir.path(),
        rt.clone(),
        PersistentSessionManagerConfig {
            policy,
            ..Default::default()
        },
    )
    .unwrap_or_else(|e| panic!("impossible de réserver un volume à tenant-a : {e}"));

    let now = 1_750_000_000_000i64;
    // tenant-b must be refused tenant-a volume, tenant-a network, and raw TENANT=NAME injection.
    for (label, req) in [
        (
            "vol tenant-a",
            req_for("tenant-b", Some("guard-creds-a"), None),
        ),
        ("net tenant-a", req_for("tenant-b", None, Some("net-a"))),
        (
            "vol injection =",
            req_for("tenant-b", Some("tenant-a=guard-creds-a"), None),
        ),
        (
            "net injection =",
            req_for("tenant-b", None, Some("tenant-a=net-a")),
        ),
    ] {
        let err = mgr.create_session(req, now).unwrap_err();
        assert!(
            matches!(
                err,
                PersistentSessionError::InvalidConfig(ref m)
                    if m.contains("is not in operator allowlist") || m.contains("invalid")
            ),
            "CLDB-130 ({label}): tenant-b non refusé : {err:?}"
        );
    }
    assert!(rt.started.lock().unwrap().is_empty());

    // Malformed tenant prefix in TENANT=NAME must be refused by validate().
    for bad in ["bad tenant!=guard-creds-a", "=guard-creds-a"] {
        let bad_policy = PersistentSessionPolicyV1 {
            allowed_guard_creds_volumes: BTreeSet::from([bad.to_owned()]),
            ..Default::default()
        };
        assert!(
            bad_policy.validate().is_err(),
            "CLDB-130: préfixe tenant invalide accepté : {bad}"
        );
    }

    // tenant-a succeeds on its own volume + network; tenant-b succeeds on its shared network.
    mgr.create_session(
        req_for("tenant-a", Some("guard-creds-a"), Some("net-a")),
        now,
    )
    .expect("tenant-a autorisé sur son volume et son réseau");
    mgr.create_session(req_for("tenant-b", None, Some("net-shared")), now + 1)
        .expect("tenant-b autorisé sur net-shared");
    assert_eq!(rt.started.lock().unwrap().len(), 2);
}

#[test]
fn cldb_130_un_seul_tenant_garde_l_ancienne_forme() {
    let dir = tempfile::tempdir().unwrap();
    let rt = Arc::new(RecordingRuntime::default());
    let policy = PersistentSessionPolicyV1 {
        allowed_guard_creds_volumes: BTreeSet::from(["guard-creds-a".to_owned()]),
        allowed_public_ca_volumes: BTreeSet::new(),
        allowed_internal_networks: BTreeSet::from(["net-a".to_owned()]),
        allowed_egress_proxy_urls: BTreeSet::new(),
    };
    let mgr = PersistentSessionManager::open_with_config(
        dir.path(),
        rt.clone(),
        PersistentSessionManagerConfig {
            policy,
            ..Default::default()
        },
    )
    .unwrap();
    let now = 1_750_000_000_000i64;
    mgr.create_session(
        req_for("tenant-a", Some("guard-creds-a"), Some("net-a")),
        now,
    )
    .expect("ancienne forme acceptée");
    assert_eq!(rt.started.lock().unwrap().len(), 1);
}
