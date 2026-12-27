use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Cldb175Runtime {
    running: Mutex<BTreeSet<String>>,
    volumes: Mutex<BTreeSet<String>>,
    removed_containers: Mutex<Vec<String>>,
    removed_volumes: Mutex<Vec<String>>,
    stuck_containers: Mutex<BTreeSet<String>>,
}

impl PersistentContainerRuntime for Cldb175Runtime {
    fn create_volume(
        &self,
        volume_name: &str,
        _labels: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.volumes.lock().unwrap().insert(volume_name.to_owned());
        Ok(())
    }

    fn verify_internal_network(&self, _network_name: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }

    fn start_container(
        &self,
        container_name: &str,
        _volume_name: &str,
        _req: &PersistentSessionCreateRequestV1,
        _labels: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.running
            .lock()
            .unwrap()
            .insert(container_name.to_owned());
        Ok(())
    }

    fn exec_in_container(
        &self,
        _container_name: &str,
        _user_uid: u32,
        _user_gid: u32,
        _argv: &[String],
        _workdir: &str,
        _timeout_secs: u64,
    ) -> Result<runtime::RawExecOutput, PersistentSessionError> {
        Ok(runtime::RawExecOutput {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        })
    }

    fn snapshot_workspace(
        &self,
        _container_name: &str,
        _user_uid: u32,
        _user_gid: u32,
        _output_path: &Path,
    ) -> Result<(String, u64), PersistentSessionError> {
        Err(PersistentSessionError::Runtime("unused".into()))
    }

    fn is_container_running(&self, container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(self.running.lock().unwrap().contains(container_name))
    }

    fn container_exists(&self, container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(self.running.lock().unwrap().contains(container_name))
    }

    fn force_remove_container(&self, container_name: &str) -> Result<(), PersistentSessionError> {
        if self
            .stuck_containers
            .lock()
            .unwrap()
            .contains(container_name)
        {
            return Err(PersistentSessionError::Runtime(format!(
                "container `{container_name}` is stuck"
            )));
        }
        self.running.lock().unwrap().remove(container_name);
        self.removed_containers
            .lock()
            .unwrap()
            .push(container_name.to_owned());
        Ok(())
    }

    fn remove_volume(&self, volume_name: &str) -> Result<(), PersistentSessionError> {
        self.volumes.lock().unwrap().remove(volume_name);
        self.removed_volumes
            .lock()
            .unwrap()
            .push(volume_name.to_owned());
        Ok(())
    }
}

struct EmptyRevocationSource;

impl PersistentRevocationSource for EmptyRevocationSource {
    fn list_active_revocations(&self) -> Result<Vec<KillSwitchRecord>, PersistentSessionError> {
        Ok(Vec::new())
    }
}

fn session_req(
    tenant: &str,
    owner: &str,
    ttl_secs: u64,
    idle_secs: u64,
) -> PersistentSessionCreateRequestV1 {
    PersistentSessionCreateRequestV1 {
        tenant_id: tenant.to_owned(),
        owner_principal_id: owner.to_owned(),
        mission_id: None,
        image_ref: "agentsandbox-worker:local".to_owned(),
        hardening: PersistentContainerHardeningV1::default(),
        egress: PersistentEgressModeV1::None,
        absolute_ttl_secs: ttl_secs,
        idle_timeout_secs: idle_secs,
        env: BTreeMap::new(),
        guard_creds_volume: None,
    }
}

#[tokio::test]
async fn cldb_175_gateway_watcher_reaps_expired_sessions_and_honors_remove_workspace_volume_flag() {
    let dir = tempfile::tempdir().unwrap();
    let rt = Arc::new(Cldb175Runtime::default());
    let ks = Arc::new(KillSwitchCoordinator::new());
    let rev_src: Arc<dyn PersistentRevocationSource> = Arc::new(EmptyRevocationSource);
    let mgr = Arc::new(
        PersistentSessionManager::open_with_config(
            dir.path(),
            Arc::clone(&rt) as Arc<dyn PersistentContainerRuntime>,
            PersistentSessionManagerConfig {
                kill_switch: Some(Arc::clone(&ks)),
                revocation_source: Some(Arc::clone(&rev_src)),
                ..PersistentSessionManagerConfig::default()
            },
        )
        .unwrap(),
    );

    let now_ms = chrono::Utc::now().timestamp_millis();
    let one_hour_ago = now_ms - 3_600_000;
    let ttl_expired = mgr
        .create_session(session_req("tenant-a", "alice", 60, 30), one_hour_ago)
        .unwrap();
    let healthy = mgr
        .create_session(session_req("tenant-a", "carol", 3_600, 600), now_ms)
        .unwrap();

    // Gateway default: --persistent-sessions-remove-workspace-on-kill is false.
    let handle = mgr.spawn_reconciling_kill_switch_watcher(
        &ks,
        Arc::clone(&rev_src),
        KillSwitchWatcherConfig {
            remove_workspace_volume: false,
            reconcile_interval: Duration::from_millis(50),
            max_removal_retries: 1,
            retry_backoff: Duration::from_millis(10),
        },
    );

    // Wait briefly so startup tick finishes, then add an idle-expired session
    // that can ONLY be reaped by the periodic watcher tick.
    tokio::time::sleep(Duration::from_millis(80)).await;
    let idle_expired = mgr
        .create_session(session_req("tenant-a", "bob", 7_200, 30), one_hour_ago)
        .unwrap();

    let reaped = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let ttl_alive = rt
                .running
                .lock()
                .unwrap()
                .contains(&ttl_expired.container_name);
            let idle_alive = rt
                .running
                .lock()
                .unwrap()
                .contains(&idle_expired.container_name);
            if !ttl_alive && !idle_alive {
                break true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or(false);
    handle.abort();

    let ttl_running = rt
        .running
        .lock()
        .unwrap()
        .contains(&ttl_expired.container_name);
    let idle_running = rt
        .running
        .lock()
        .unwrap()
        .contains(&idle_expired.container_name);
    assert!(
        reaped,
        "expired persistent sessions remained running under gateway watcher (ttl_running={ttl_running}, idle_running={idle_running})",
    );
    assert!(
        rt.running.lock().unwrap().contains(&healthy.container_name),
        "healthy non-expired session must stay running"
    );
    let (ttl_vol_kept, idle_vol_kept) = {
        let vols = rt.volumes.lock().unwrap();
        (
            vols.contains(&ttl_expired.workspace_volume),
            vols.contains(&idle_expired.workspace_volume),
        )
    };
    let removed_vols_empty = rt.removed_volumes.lock().unwrap().is_empty();
    assert!(
        ttl_vol_kept && idle_vol_kept && removed_vols_empty,
        "workspace volumes must NEVER be deleted when remove_workspace_volume is false"
    );
    let active = mgr.store.list_active_for_tenant("tenant-a").unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].session_id, healthy.session_id);

    // Witness with remove_workspace_volume = true: expired volume must be removed.
    let dir2 = tempfile::tempdir().unwrap();
    let rt2 = Arc::new(Cldb175Runtime::default());
    let ks2 = Arc::new(KillSwitchCoordinator::new());
    let mgr2 = Arc::new(
        PersistentSessionManager::open_with_config(
            dir2.path(),
            Arc::clone(&rt2) as Arc<dyn PersistentContainerRuntime>,
            PersistentSessionManagerConfig {
                kill_switch: Some(Arc::clone(&ks2)),
                revocation_source: Some(Arc::clone(&rev_src)),
                ..PersistentSessionManagerConfig::default()
            },
        )
        .unwrap(),
    );
    let exp2 = mgr2
        .create_session(session_req("tenant-b", "dave", 60, 30), one_hour_ago)
        .unwrap();
    let handle2 = mgr2.spawn_reconciling_kill_switch_watcher(
        &ks2,
        Arc::clone(&rev_src),
        KillSwitchWatcherConfig {
            remove_workspace_volume: true,
            reconcile_interval: Duration::from_millis(50),
            max_removal_retries: 1,
            retry_backoff: Duration::from_millis(10),
        },
    );
    let vol_removed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !rt2.volumes.lock().unwrap().contains(&exp2.workspace_volume) {
                break true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or(false);
    handle2.abort();
    assert!(
        vol_removed,
        "expired workspace volume must be removed when remove_workspace_volume is true"
    );
}

#[test]
fn cldb_175_reap_expired_continues_past_stuck_container_error() {
    let dir = tempfile::tempdir().unwrap();
    let rt = Arc::new(Cldb175Runtime::default());
    let mgr = PersistentSessionManager::open(
        dir.path(),
        Arc::clone(&rt) as Arc<dyn PersistentContainerRuntime>,
        PersistentSessionQuotaV1::default(),
    )
    .unwrap();

    let t0 = 1_700_000_000_000_i64;
    let first = mgr
        .create_session(session_req("tenant-a", "alice", 60, 30), t0)
        .unwrap();
    let second = mgr
        .create_session(session_req("tenant-a", "bob", 60, 30), t0)
        .unwrap();
    let healthy = mgr
        .create_session(session_req("tenant-a", "carol", 3_600, 600), t0 + 120_000)
        .unwrap();

    // Force BOTH possible SQLite iteration orders to hit the stuck container first:
    // mark whichever session is listed first as stuck.
    let active_order = mgr.store.list_all_active().unwrap();
    let stuck_session = active_order
        .iter()
        .find(|s| s.session_id == first.session_id || s.session_id == second.session_id)
        .unwrap()
        .clone();
    let other_expired = if stuck_session.session_id == first.session_id {
        second
    } else {
        first
    };
    rt.stuck_containers
        .lock()
        .unwrap()
        .insert(stuck_session.container_name.clone());

    let reap_res = mgr.reap_expired(t0 + 120_000, false);
    assert!(
        reap_res.is_err(),
        "reap_expired must still report the stuck container error"
    );
    assert!(
        !rt.running
            .lock()
            .unwrap()
            .contains(&other_expired.container_name),
        "a single stuck container must not block reaping of subsequent expired sessions"
    );
    assert!(
        rt.running
            .lock()
            .unwrap()
            .contains(&stuck_session.container_name),
        "stuck container must remain running until actually removed"
    );
    assert!(
        rt.running.lock().unwrap().contains(&healthy.container_name),
        "healthy session must not be touched"
    );
    assert!(
        rt.volumes
            .lock()
            .unwrap()
            .contains(&other_expired.workspace_volume),
        "workspace volume must stay intact when remove_workspace_volume is false"
    );
    let stored_other = mgr
        .store
        .get_session_for_tenant("tenant-a", other_expired.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(stored_other.state, PersistentSessionStateV1::Expired);
}
