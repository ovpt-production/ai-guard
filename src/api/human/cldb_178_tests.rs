use super::map_service_error;
use crate::persistent_session::runtime::RawExecOutput;
use crate::persistent_session::{
    CliContainerRuntime, PersistentContainerHardeningV1, PersistentContainerRuntime,
    PersistentEgressModeV1, PersistentSessionCreateRequestV1, PersistentSessionError,
    PersistentSessionHttpService, PersistentSessionManager, PersistentSessionQuotaV1,
    PersistentSessionStore,
};
use crate::redaction::Redactor;
use axum::http::StatusCode;
use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use tempfile::TempDir;

fn req() -> PersistentSessionCreateRequestV1 {
    PersistentSessionCreateRequestV1 {
        tenant_id: "tenant-a".to_owned(),
        owner_principal_id: "user:alice".to_owned(),
        mission_id: None,
        image_ref: "agentsandbox-worker:local".to_owned(),
        hardening: PersistentContainerHardeningV1::default(),
        egress: PersistentEgressModeV1::None,
        absolute_ttl_secs: 3_600,
        idle_timeout_secs: 600,
        env: BTreeMap::new(),
        guard_creds_volume: None,
    }
}

#[test]
fn cldb_178_timed_out_exec_audits_unconfirmed_and_returns_result_unknown_without_retry() {
    let dir = TempDir::new().unwrap();
    let script_path = dir.path().join("fake_engine.sh");
    let script = "#!/bin/sh\n\
case \"$1\" in\n\
  volume|run|rm) exit 0 ;;\n\
  inspect) echo true; exit 0 ;;\n\
  exec)\n\
    case \"$*\" in\n\
      *slow-cmd*) sleep 5; echo done; exit 0 ;;\n\
      *) echo fast-ok; exit 0 ;;\n\
    esac\n\
    ;;\n\
esac\n\
exit 0\n";
    std::fs::write(&script_path, script).unwrap();
    std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700)).unwrap();

    let state_dir = dir.path().join("state");
    let runtime = Arc::new(CliContainerRuntime::with_program(script_path));
    let mgr =
        PersistentSessionManager::open(&state_dir, runtime, PersistentSessionQuotaV1::default())
            .unwrap();
    let now_ms = 1_700_000_000_000_i64;
    let rec = mgr.create_session(req(), now_ms).unwrap();

    // 1. Timed-out exec (timeout_secs = 1 against sleep 5).
    let err = mgr
        .exec_in_session(
            rec.session_id,
            "tenant-a",
            "user:alice",
            &["slow-cmd".to_owned()],
            "/workspace",
            1,
            now_ms + 1_000,
        )
        .expect_err("timed out exec must fail");

    let (svc_status, svc_code) = PersistentSessionHttpService::error_to_http_status(&err);
    assert_eq!(
        svc_status,
        StatusCode::GATEWAY_TIMEOUT,
        "timed out exec must map to HTTP 504, got {svc_status} ({err})"
    );
    assert_eq!(
        svc_code, "result_unknown",
        "timed out exec must map to machine code result_unknown"
    );

    let (http_status, axum::Json(body)) = map_service_error(&Redactor::new(vec![]), err);
    assert_eq!(http_status, StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(body["error"]["code"], "result_unknown");
    assert_eq!(
        body["error"]["retry_action"], "none",
        "timed out exec must NOT advise blind retry while command may still run in container"
    );

    let store = PersistentSessionStore::open(&state_dir).unwrap();
    store.verify_audit_chain_for_tenant("tenant-a").unwrap();
    let events = store.list_audit_events_for_tenant("tenant-a").unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.event_kind == "exec_requested" && e.detail.contains("seq=1")),
        "exec_requested seq=1 must be present"
    );
    assert!(
        events.iter().any(|e| {
            e.event_kind == "exec_unconfirmed"
                && e.detail.contains("seq=1")
                && e.detail.contains("reason=timed_out")
        }),
        "timed out exec must append exec_unconfirmed with seq=1 and reason=timed_out; audit={events:?}"
    );

    // 2. Witness: normal fast exec still records exec_completed and no extra exec_unconfirmed.
    let ok = mgr
        .exec_in_session(
            rec.session_id,
            "tenant-a",
            "user:alice",
            &["fast-cmd".to_owned()],
            "/workspace",
            5,
            now_ms + 5_000,
        )
        .unwrap();
    assert_eq!(ok.exit_code, 0);
    assert_eq!(ok.stdout.trim(), "fast-ok");
    let events_after = store.list_audit_events_for_tenant("tenant-a").unwrap();
    assert!(
        events_after
            .iter()
            .any(|e| e.event_kind == "exec_completed" && e.detail.contains("seq=2"))
    );
    assert_eq!(
        events_after
            .iter()
            .filter(|e| e.event_kind == "exec_unconfirmed")
            .count(),
        1
    );
}

struct FailingExecRuntime;

impl PersistentContainerRuntime for FailingExecRuntime {
    fn create_volume(
        &self,
        _volume_name: &str,
        _labels: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn verify_internal_network(&self, _network_name: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn start_container(
        &self,
        _container_name: &str,
        _volume_name: &str,
        _req: &PersistentSessionCreateRequestV1,
        _labels: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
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
    ) -> Result<RawExecOutput, PersistentSessionError> {
        Err(PersistentSessionError::Runtime(
            "daemon socket closed".into(),
        ))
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
    fn is_container_running(&self, _container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(true)
    }
    fn container_exists(&self, _container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(true)
    }
    fn force_remove_container(&self, _container_name: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn remove_volume(&self, _volume_name: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
}

#[test]
fn cldb_178_engine_error_exec_audits_unconfirmed_engine_error() {
    let dir = TempDir::new().unwrap();
    let state_dir = dir.path().join("state");
    let mgr = PersistentSessionManager::open(
        &state_dir,
        Arc::new(FailingExecRuntime),
        PersistentSessionQuotaV1::default(),
    )
    .unwrap();
    let now_ms = 1_700_000_000_000_i64;
    let rec = mgr.create_session(req(), now_ms).unwrap();

    let err = mgr
        .exec_in_session(
            rec.session_id,
            "tenant-a",
            "user:alice",
            &["cargo".to_owned()],
            "/workspace",
            10,
            now_ms + 1_000,
        )
        .expect_err("engine error must fail");
    let (svc_status, svc_code) = PersistentSessionHttpService::error_to_http_status(&err);
    assert_eq!(svc_status, StatusCode::BAD_GATEWAY);
    assert_eq!(svc_code, "runtime_error");

    let store = PersistentSessionStore::open(&state_dir).unwrap();
    let events = store.list_audit_events_for_tenant("tenant-a").unwrap();
    assert!(
        events.iter().any(|e| {
            e.event_kind == "exec_unconfirmed"
                && e.detail.contains("seq=1")
                && e.detail.contains("reason=engine_error")
        }),
        "engine failure during exec must append exec_unconfirmed with reason=engine_error; audit={events:?}"
    );
}
