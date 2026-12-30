//! Mandat M315 — Lot 2C `[6]` (`ai-guard <-> unleash-web` v3 request-bound HMAC contract,
//! cross-generation `proxy_hmac_key` + GuardPort credential rotation, `AIGUARD_WORKSPACE_GENERATION`
//! Pod/container env injection, and `/run/secrets/ui-proxy-hmac.key` secret isolation).

#![cfg(unix)]

use agentsandbox::{
    aifm::{
        AIGUARD_PROXY_AUTH_VERSION_V3, AifmAllowedImageV1, AifmClock, AifmMachineCredentialConfig,
        AifmMachineIdentity, AifmMachineRole, AifmService, AifmServiceRuntimeOptions,
        EMPTY_BODY_SHA256_HEX, HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256,
        HEADER_AIGUARD_NONCE, PERSISTENT_WORKSPACE_SCHEMA_V1, PROXY_REQUEST_HMAC_DOMAIN_V3,
        PersistentWorkspaceActionRequestV1, PersistentWorkspaceBackend,
        PersistentWorkspaceBackendError, PersistentWorkspaceC14RelayConfigV1,
        PersistentWorkspaceRecordV1, PersistentWorkspaceResourcesV1,
        PersistentWorkspaceRuntimeKindV1, PersistentWorkspaceStateV1, build_docker_run_args,
        build_kubernetes_workspace_pod, build_zero_secret_worker_env,
        derive_workspace_guard_credentials_for_generation, generate_proxy_request_nonce,
        sha256_hex_lowercase, sign_proxy_request_headers_v3, verify_proxy_request_signature_v3,
    },
    guard_v1::kill_switch::KillSwitchCoordinator,
    policy::Policy,
    redaction::Redactor,
    runtime::kubernetes::{
        BackendFuture, DeleteJobOutcome, JobLaunchSpec, KubernetesJobError, MissionRequestPurpose,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation,
    },
};
use serde_json::json;
use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicI64, Ordering},
};
use tempfile::TempDir;
use uuid::Uuid;

const READINESS_POLICY_JSON: &str = r#"{
  "allowed_argv": [["/usr/local/bin/unleash-worker"]],
  "denied_executables": [
    "sh","bash","curl","wget","rm","dd","mkfs","mount","umount",
    "sudo","su","docker","podman","nsenter","unshare","reboot","shutdown"
  ]
}"#;
const IMAGE_DIGEST: &str =
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IMAGE_REF: &str = "registry.invalid/unleash@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct FixedClock(AtomicI64);
impl AifmClock for FixedClock {
    fn now_unix(&self) -> i64 {
        self.0.load(Ordering::Relaxed)
    }
}

struct NoopMissionBackend;
impl MissionRuntimeBackend for NoopMissionBackend {
    fn cluster_id(&self) -> &str {
        "m315-test"
    }
    fn namespace(&self) -> &str {
        "ai-guard"
    }
    fn check_sandbox_qualified<'a>(
        &'a self,
        _: MissionResourceProfileV1,
        _: Option<&'a str>,
        _: Option<&'a str>,
    ) -> BackendFuture<'a, Option<RuntimeClassObservation>> {
        Box::pin(async { Ok(None) })
    }
    fn create_job<'a>(&'a self, _: &'a JobLaunchSpec) -> BackendFuture<'a, ObservedJob> {
        Box::pin(async { Err(KubernetesJobError::AlreadyExists) })
    }
    fn get_job<'a>(&'a self, _: &'a str) -> BackendFuture<'a, Option<ObservedJob>> {
        Box::pin(async { Ok(None) })
    }
    fn observe_job_pods<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BackendFuture<'a, Vec<ObservedJobPod>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn get_job_for<'a>(
        &'a self,
        _: MissionRequestPurpose,
        _: &'a str,
    ) -> BackendFuture<'a, Option<ObservedJob>> {
        Box::pin(async { Ok(None) })
    }
    fn delete_job_with_uid<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BackendFuture<'a, DeleteJobOutcome> {
        Box::pin(async { Ok(DeleteJobOutcome::AlreadyAbsent) })
    }
}

#[derive(Default)]
struct RecordingPwBackend {
    launches: Mutex<Vec<(u64, Vec<u8>)>>,
}

impl PersistentWorkspaceBackend for RecordingPwBackend {
    fn runtime_kind(&self) -> PersistentWorkspaceRuntimeKindV1 {
        PersistentWorkspaceRuntimeKindV1::Kubernetes
    }

    fn start_workspace(
        &self,
        record: &PersistentWorkspaceRecordV1,
        proxy_hmac_key: &[u8],
    ) -> Result<String, PersistentWorkspaceBackendError> {
        self.launches
            .lock()
            .unwrap()
            .push((record.generation, proxy_hmac_key.to_vec()));
        Ok(format!("http://10.42.0.{}:3000", record.generation))
    }

    fn pause_workspace(
        &self,
        _record: &PersistentWorkspaceRecordV1,
    ) -> Result<(), PersistentWorkspaceBackendError> {
        Ok(())
    }

    fn checkpoint_workspace(
        &self,
        _record: &PersistentWorkspaceRecordV1,
        _output_path: &Path,
    ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
        Err(PersistentWorkspaceBackendError::new("unused", false))
    }

    fn kill_workspace(
        &self,
        _record: &PersistentWorkspaceRecordV1,
        _remove_volume: bool,
    ) -> Result<bool, PersistentWorkspaceBackendError> {
        Ok(false)
    }
}

fn sample_workspace_record(
    installation_id: Uuid,
    tenant_id: Uuid,
    workspace_id: Uuid,
    generation: u64,
    now: i64,
) -> PersistentWorkspaceRecordV1 {
    PersistentWorkspaceRecordV1 {
        schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.into(),
        workspace_id,
        installation_id,
        tenant_id,
        data_workspace_id: None,
        data_workspace_slug: None,
        owner_principal_id: "alice@tenant".into(),
        owner_display_name: "Alice Martin".into(),
        label: "m315-ws".into(),
        state: PersistentWorkspaceStateV1::Provisioning,
        generation,
        runtime_kind: PersistentWorkspaceRuntimeKindV1::Kubernetes,
        image_digest: IMAGE_DIGEST.into(),
        image_ref: IMAGE_REF.into(),
        volume_name: format!("aig-pw-vol-{}", workspace_id.simple()),
        workload_name: format!("aig-pw-wl-{}", workspace_id.simple()),
        internal_ui_endpoint: None,
        ui_base_path: format!("/ui-proxy/workspaces/{workspace_id}"),
        resources: PersistentWorkspaceResourcesV1::default(),
        idle_sleep_secs: 1800,
        ttl_secs: 86_400,
        c14_relay_config: PersistentWorkspaceC14RelayConfigV1 {
            relay_url: "https://relay.invalid:8447".into(),
            model_profile_id: "sovereign-default".into(),
            mtls_secret_name: Some("unleash-worker-mtls".into()),
            guardport_url: "https://guardport.invalid:8443".into(),
            return_url: None,
            internal_ui_port: 3000,
            relay_token: None,
        },
        latest_checkpoint_sha256: None,
        latest_checkpoint_bytes: None,
        storage_bytes_used: 0,
        created_at: now,
        updated_at: now,
        last_active_at: now,
        expires_at: now + 3600,
        killed_at: None,
        kill_reason: None,
    }
}

#[test]
fn m315_6_pause_resume_rotates_hmac_key_and_immediately_revokes_previous_generation() {
    let temp = TempDir::new().unwrap();
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let aifm_dir = temp.path().join("aifm_state");
    fs::create_dir_all(&aifm_dir).unwrap();
    fs::set_permissions(&aifm_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let installation_id = Uuid::new_v4();
    let tenant_id = Uuid::new_v4();
    let workspace_id = Uuid::new_v4();
    let principal_id = Uuid::new_v4();
    let now = 1_800_000_000i64;
    let clock = Arc::new(FixedClock(AtomicI64::new(now)));
    let pw_backend = Arc::new(RecordingPwBackend::default());

    let op_tok_path = temp.path().join("op.token");
    fs::write(&op_tok_path, "m315-aifm-operator-token-0000000000000001").unwrap();
    fs::set_permissions(&op_tok_path, fs::Permissions::from_mode(0o600)).unwrap();

    let initial_policy: Policy = serde_json::from_str(READINESS_POLICY_JSON).unwrap();
    let options = AifmServiceRuntimeOptions {
        tenant_id,
        installation_id,
        max_active_missions: 8,
        policy_freshness_window_seconds: 30,
        watched_policy_file: None,
        worker_service_account: "ai-guard-unleash-workspace-worker".into(),
        workload_issuer: "https://issuer.local.invalid".into(),
        projected_token_audience: "aifm-c12".into(),
        projected_token_expiration_seconds: 600,
        gvisor_runtime_class_name: Some("gvisor".into()),
        gvisor_runtime_class_handler: Some("runsc".into()),
        worker_mtls_secret_name: Some("unleash-worker-mtls".into()),
        allowed_images: vec![AifmAllowedImageV1 {
            image_digest: IMAGE_DIGEST.into(),
            image_ref: IMAGE_REF.into(),
        }],
    };
    let credentials = vec![AifmMachineCredentialConfig {
        credential_id: "cred-m315".into(),
        principal_id,
        tenant_id,
        installation_id,
        role: AifmMachineRole::MissionOperator,
        token_file: op_tok_path,
        mtls_allowed_identities: Vec::new(),
    }];
    let (service, _policy_handle, _redactor) = AifmService::new(
        &aifm_dir,
        options,
        &credentials,
        initial_policy,
        READINESS_POLICY_JSON.as_bytes(),
        Arc::new(NoopMissionBackend),
        Arc::clone(&clock) as Arc<dyn AifmClock>,
        &Redactor::new(Vec::new()),
    )
    .unwrap();
    service
        .attach_persistent_workspace_backend(
            Arc::clone(&pw_backend) as Arc<dyn PersistentWorkspaceBackend>
        )
        .unwrap();

    let initial_key = [0x11u8; 32];
    let rec = sample_workspace_record(installation_id, tenant_id, workspace_id, 1, now);
    service
        .store()
        .create_persistent_workspace(&rec, &initial_key, "alice@tenant", None, now)
        .unwrap();

    let identity = AifmMachineIdentity {
        credential_id: "cred-m315".into(),
        principal_id,
        tenant_id,
        installation_id,
        role: AifmMachineRole::MissionOperator,
        mtls_allowed_identities: Vec::new(),
    };

    // 1. Start (gen 1 -> gen 2): key MUST rotate and backend MUST receive gen 2 + rotated key.
    let started = service
        .start_persistent_workspace(
            &identity,
            installation_id,
            workspace_id,
            PersistentWorkspaceActionRequestV1 {
                schema_version: Some(PERSISTENT_WORKSPACE_SCHEMA_V1.into()),
                reason: Some("initial-start".into()),
                data_workspace_id: None,
            },
        )
        .unwrap();
    assert_eq!(started.generation, 2);
    let (db_rec_2, key_gen_2) = service
        .store()
        .get_persistent_workspace_with_hmac_key(installation_id, tenant_id, workspace_id)
        .unwrap()
        .unwrap();
    assert_eq!(db_rec_2.generation, 2);
    assert_ne!(
        key_gen_2.as_slice(),
        initial_key.as_slice(),
        "start MUST rotate proxy_hmac_key away from initial creation key"
    );

    let (guard_tok_gen_2, guard_hmac_gen_2) =
        derive_workspace_guard_credentials_for_generation(&key_gen_2, tenant_id, workspace_id, 2)
            .unwrap();
    let ks = KillSwitchCoordinator::new();
    let authed_2 = service
        .authenticate_workspace_guard_token(&guard_tok_gen_2, &ks)
        .expect("gen 2 GuardPort bearer token must authenticate while gen 2 is running");
    assert_eq!(authed_2.signing_hmac_key, guard_hmac_gen_2.as_bytes());

    // Sign a v3 proxy request for generation 2.
    let nonce_2 = generate_proxy_request_nonce().unwrap();
    let sig_gen_2 = sign_proxy_request_headers_v3(
        &key_gen_2,
        tenant_id,
        "alice@tenant",
        "Alice Martin",
        workspace_id,
        None,
        2,
        now,
        &nonce_2,
        "GET",
        "/api/v1/auth/status",
        EMPTY_BODY_SHA256_HEX,
    )
    .unwrap();
    assert!(verify_proxy_request_signature_v3(
        &key_gen_2,
        tenant_id,
        "alice@tenant",
        "Alice Martin",
        workspace_id,
        None,
        2,
        now,
        &nonce_2,
        "GET",
        "/api/v1/auth/status",
        EMPTY_BODY_SHA256_HEX,
        &sig_gen_2,
    ));

    // 2. Pause -> Resume (gen 2 -> gen 3): key MUST rotate again, immediately invalidating gen 2!
    service
        .pause_persistent_workspace(
            &identity,
            installation_id,
            workspace_id,
            PersistentWorkspaceActionRequestV1 {
                schema_version: Some(PERSISTENT_WORKSPACE_SCHEMA_V1.into()),
                reason: Some("pause-for-rotation".into()),
                data_workspace_id: None,
            },
        )
        .unwrap();
    let resumed = service
        .start_persistent_workspace(
            &identity,
            installation_id,
            workspace_id,
            PersistentWorkspaceActionRequestV1 {
                schema_version: Some(PERSISTENT_WORKSPACE_SCHEMA_V1.into()),
                reason: Some("resume-gen-3".into()),
                data_workspace_id: None,
            },
        )
        .unwrap();
    assert_eq!(resumed.generation, 3);

    let (db_rec_3, key_gen_3) = service
        .store()
        .get_persistent_workspace_with_hmac_key(installation_id, tenant_id, workspace_id)
        .unwrap()
        .unwrap();
    assert_eq!(db_rec_3.generation, 3);
    assert_ne!(
        key_gen_3, key_gen_2,
        "pause/resume MUST rotate proxy_hmac_key across generation N -> N+1"
    );

    // Backend launches recorded exact (generation, rotated_key) pairs matching SQLite.
    let launches = pw_backend.launches.lock().unwrap().clone();
    assert_eq!(launches.len(), 2);
    assert_eq!(launches[0], (2, key_gen_2.clone()));
    assert_eq!(launches[1], (3, key_gen_3.clone()));

    // (a) Gen-2 signature MUST FAIL immediately against Gen-3 key.
    assert!(
        !verify_proxy_request_signature_v3(
            &key_gen_3,
            tenant_id,
            "alice@tenant",
            "Alice Martin",
            workspace_id,
            None,
            2,
            now,
            &nonce_2,
            "GET",
            "/api/v1/auth/status",
            EMPTY_BODY_SHA256_HEX,
            &sig_gen_2,
        ),
        "signature from generation 2 MUST fail immediately after rotation to generation 3"
    );

    // (b) Gen-2 GuardPort Bearer token MUST FAIL immediately after resume to Gen-3,
    // while Gen-3 GuardPort Bearer token succeeds.
    assert!(
        service
            .authenticate_workspace_guard_token(&guard_tok_gen_2, &ks)
            .is_err(),
        "GuardPort Bearer token from generation 2 MUST be revoked at generation 3"
    );
    let (guard_tok_gen_3, guard_hmac_gen_3) =
        derive_workspace_guard_credentials_for_generation(&key_gen_3, tenant_id, workspace_id, 3)
            .unwrap();
    assert_ne!(guard_tok_gen_3, guard_tok_gen_2);
    assert_ne!(guard_hmac_gen_3, guard_hmac_gen_2);
    // Even with the SAME key, generation N vs N+1 MUST derive distinct GuardPort credentials.
    let (same_key_gen_2, same_key_hmac_2) =
        derive_workspace_guard_credentials_for_generation(&key_gen_3, tenant_id, workspace_id, 2)
            .unwrap();
    assert_ne!(same_key_gen_2, guard_tok_gen_3);
    assert_ne!(same_key_hmac_2, guard_hmac_gen_3);

    let authed_3 = service
        .authenticate_workspace_guard_token(&guard_tok_gen_3, &ks)
        .expect("gen 3 GuardPort bearer token must authenticate");
    assert_eq!(authed_3.signing_hmac_key, guard_hmac_gen_3.as_bytes());

    // (c) Worker env, Docker args, and K8s Pod manifest MUST inject AIGUARD_WORKSPACE_GENERATION=3
    // and enforce 0400 read-only /run/secrets/ui-proxy-hmac.key isolated from initContainers.
    let env = build_zero_secret_worker_env(&db_rec_3, Some("https://ws.example.invalid")).unwrap();
    assert_eq!(
        env.get("AIGUARD_WORKSPACE_GENERATION").map(String::as_str),
        Some("3")
    );
    let docker_args = build_docker_run_args(
        &db_rec_3,
        "aig-internal",
        "runsc",
        Some(Path::new("/var/lib/ai-guard/ws.hmac.key")),
        None,
        Some("https://ws.example.invalid"),
    )
    .unwrap();
    assert!(
        docker_args
            .iter()
            .any(|a| a == "AIGUARD_WORKSPACE_GENERATION=3"),
        "Docker worker container must receive AIGUARD_WORKSPACE_GENERATION=3"
    );
    let pod = build_kubernetes_workspace_pod(
        "ai-guard",
        &db_rec_3,
        "ai-guard-unleash-workspace-worker",
        "gvisor",
        Some("unleash-worker-mtls"),
        "aig-pw-hmac-sec",
        Some("https://ws.example.invalid"),
    )
    .unwrap();
    let worker_env = pod["spec"]["containers"][0]["env"].as_array().unwrap();
    assert!(
        worker_env.iter().any(|e| {
            e["name"].as_str() == Some("AIGUARD_WORKSPACE_GENERATION")
                && e["value"].as_str() == Some("3")
        }),
        "Kubernetes workspace Pod must inject AIGUARD_WORKSPACE_GENERATION=3"
    );
    // Secret isolation: ui-proxy-hmac volume is mode 0400 (256), readOnly, and absent from initContainers.
    let hmac_vol = pod["spec"]["volumes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == "ui-proxy-hmac")
        .expect("ui-proxy-hmac volume");
    assert_eq!(hmac_vol["secret"]["defaultMode"], json!(256));
    let worker_mount = pod["spec"]["containers"][0]["volumeMounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["mountPath"] == "/run/secrets/ui-proxy-hmac.key")
        .expect("ui-proxy-hmac mount");
    assert_eq!(worker_mount["readOnly"], json!(true));
    for init_c in pod["spec"]["initContainers"].as_array().unwrap() {
        let init_mounts = init_c["volumeMounts"].as_array().unwrap();
        assert!(
            !init_mounts.iter().any(|m| m["name"] == "ui-proxy-hmac"),
            "initContainer must NEVER mount /run/secrets/ui-proxy-hmac.key"
        );
    }
}

#[test]
fn m315_6_v3_request_binding_rejects_method_path_query_body_and_nonce_replay() {
    assert_eq!(
        PROXY_REQUEST_HMAC_DOMAIN_V3,
        b"aiguard.ui_proxy.request.v3\0"
    );
    assert_eq!(HEADER_AIGUARD_AUTH_VERSION, "x-aiguard-auth-version");
    assert_eq!(HEADER_AIGUARD_NONCE, "x-aiguard-nonce");
    assert_eq!(HEADER_AIGUARD_BODY_SHA256, "x-aiguard-body-sha256");
    assert_eq!(AIGUARD_PROXY_AUTH_VERSION_V3, "3");
    assert_eq!(sha256_hex_lowercase(b""), EMPTY_BODY_SHA256_HEX);

    // Deterministic cross-repo test vector shared with Unleash (`aiguard_proxy.rs`).
    let key = [0x42u8; 32];
    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
    let data_workspace_id = Uuid::from_u128(0xdead_beef_cafe_babe_0123_4567_89ab_cdef);
    let nonce = "0123456789abcdef0123456789abcdef";
    let body = br#"{"action":"run"}"#;
    let body_sha = sha256_hex_lowercase(body);
    let ts_unix = 1_800_000_000i64;

    let sig_unscoped = sign_proxy_request_headers_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        None,
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=strict",
        &body_sha,
    )
    .unwrap();
    let sig_scoped = sign_proxy_request_headers_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=strict",
        &body_sha,
    )
    .unwrap();
    assert_ne!(sig_unscoped, sig_scoped);

    assert_eq!(
        body_sha,
        "ad3c2a08c5c85ca19511fa98f4c129be3b8ef474023f0e2209e7affbdd6cfb72"
    );
    assert_eq!(
        sig_unscoped,
        "3acb04116a15177a805f2df9539dacccb18262b0c7b4e24c01b0968c1faa8286"
    );
    assert_eq!(
        sig_scoped,
        "917782157134fb990d0e59a97004ff4e5227d0cebc9114c2cd3522879ba84d1b"
    );

    // Valid signature passes.
    assert!(verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=strict",
        &body_sha,
        &sig_scoped,
    ));

    // Method substitution MUST fail.
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "DELETE",
        "/api/v1/commands?mode=strict",
        &body_sha,
        &sig_scoped,
    ));

    // Path substitution MUST fail.
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/secrets/import?mode=strict",
        &body_sha,
        &sig_scoped,
    ));

    // Query substitution MUST fail.
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=bypass",
        &body_sha,
        &sig_scoped,
    ));

    // Body tampering MUST fail.
    let tampered_body_sha = sha256_hex_lowercase(br#"{"action":"delete_all"}"#);
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=strict",
        &tampered_body_sha,
        &sig_scoped,
    ));

    // Different generation MUST fail.
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        8,
        ts_unix,
        nonce,
        "POST",
        "/api/v1/commands?mode=strict",
        &body_sha,
        &sig_scoped,
    ));

    // Nonce substitution MUST fail, and generated nonces are unique 32-char lowercase hex.
    assert!(!verify_proxy_request_signature_v3(
        &key,
        tenant_id,
        "user-alice",
        "Alice Martin",
        workspace_id,
        Some(data_workspace_id),
        7,
        ts_unix,
        "fedcba9876543210fedcba9876543210",
        "POST",
        "/api/v1/commands?mode=strict",
        &body_sha,
        &sig_scoped,
    ));
    let mut seen = HashSet::new();
    for _ in 0..64 {
        let n = generate_proxy_request_nonce().unwrap();
        assert_eq!(n.len(), 32);
        assert!(seen.insert(n), "CSPRNG nonces must never repeat");
    }
}
