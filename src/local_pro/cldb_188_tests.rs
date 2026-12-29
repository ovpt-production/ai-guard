use super::*;
use crate::local_pro::{
    build_validation_verdict,
    config::{
        BubblewrapBackendOptionsV1, ContainerBackendOptionsV1, HECTOR_LOCAL_PRO_SCHEMA_VERSION,
        HectorLocalProConfigV1, HectorMtlsChannelV1, LocalInferenceConfigV1,
        LocalInferenceRuntimeV1, LocalProBackendV1, ResourceLimitsV1, WorkerIdentityBindingV1,
    },
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::process::Command as StdCommand;

struct LocalProTestFixture {
    _root: tempfile::TempDir,
    ca_cert: PathBuf,
    client_cert: PathBuf,
    client_key: PathBuf,
    workspace: PathBuf,
    private_tmp: PathBuf,
    relay_dir: PathBuf,
}

impl LocalProTestFixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let canonical = root.path().canonicalize().unwrap();
        let workspace = canonical.join("workspace");
        let private_tmp = canonical.join("tmp");
        let relay_dir = canonical.join("relay");
        let pki_dir = canonical.join("pki");
        for d in [&workspace, &private_tmp, &relay_dir, &pki_dir] {
            std::fs::create_dir(d).unwrap();
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let ca_cert = pki_dir.join("ca.pem");
        let client_cert = pki_dir.join("client.pem");
        let client_key = pki_dir.join("client.key");
        let status = StdCommand::new("/usr/bin/openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-keyout",
                client_key.to_str().unwrap(),
                "-out",
                client_cert.to_str().unwrap(),
                "-days",
                "1",
                "-subj",
                "/CN=cldb-188.local",
            ])
            .status()
            .expect("run /usr/bin/openssl");
        assert!(status.success(), "openssl cert generation failed");
        std::fs::copy(&client_cert, &ca_cert).unwrap();
        std::fs::set_permissions(&ca_cert, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::set_permissions(&client_cert, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::set_permissions(&client_key, std::fs::Permissions::from_mode(0o600)).unwrap();

        Self {
            _root: root,
            ca_cert,
            client_cert,
            client_key,
            workspace,
            private_tmp,
            relay_dir,
        }
    }

    fn config(&self, backend: LocalProBackendV1, pin: Option<&str>) -> HectorLocalProConfigV1 {
        let container = match backend {
            LocalProBackendV1::DockerRootless | LocalProBackendV1::PodmanRootless => {
                Some(ContainerBackendOptionsV1 {
                    image: "agentsandbox-worker:local-pro".into(),
                    runtime_program: None,
                    user: "65532:65532".into(),
                    loopback_egress_network: None,
                })
            }
            _ => None,
        };
        let bubblewrap = match backend {
            LocalProBackendV1::LinuxBubblewrap => Some(BubblewrapBackendOptionsV1 {
                bwrap_program: None,
                seccomp_fd: 3,
                local_inference_socket: Some(self.relay_dir.join("ollama.sock")),
            }),
            _ => None,
        };
        let local_relay_socket = match backend {
            LocalProBackendV1::MacosSeatbelt | LocalProBackendV1::LinuxBubblewrap => {
                Some(self.relay_dir.join("hector-mtls.sock"))
            }
            _ => None,
        };
        HectorLocalProConfigV1 {
            schema_version: HECTOR_LOCAL_PRO_SCHEMA_VERSION,
            allow_external: false,
            backend,
            worker_identity: WorkerIdentityBindingV1 {
                account_id: "acct-188".into(),
                tenant_id: "tenant-188".into(),
                generation: 1,
            },
            hector_channel: HectorMtlsChannelV1 {
                endpoint: "https://hector.example.invalid:443/internal/v1/worker-missions".into(),
                ca_bundle_path: self.ca_cert.clone(),
                client_cert_path: self.client_cert.clone(),
                client_key_path: self.client_key.clone(),
                pinned_server_sha256: pin.map(str::to_owned),
                local_relay_socket,
                local_relay_port: None,
            },
            local_inference: LocalInferenceConfigV1 {
                runtime: LocalInferenceRuntimeV1::Ollama,
                endpoint: "http://127.0.0.1:11434".into(),
                model: "qwen2.5-coder:3b".into(),
            },
            workspace_root: self.workspace.clone(),
            private_temp_dir: self.private_tmp.clone(),
            limits: ResourceLimitsV1 {
                timeout_seconds: 15,
                memory_mb: 64,
                pids_limit: 8,
                tmpfs_mb: 64,
                cpu_cores: Some(2),
            },
            extra_env: BTreeMap::new(),
            container,
            bubblewrap,
        }
    }
}

fn unenforced_list(v: &Value, label: &str) -> Vec<String> {
    v.get("limits_not_enforced")
        .and_then(Value::as_array)
        .unwrap_or_else(|| {
            panic!("CLDB-188: {label} must expose `limits_not_enforced` array, got {v}")
        })
        .iter()
        .map(|item| item.as_str().expect("string item").to_owned())
        .collect()
}

#[test]
fn cldb_188_validate_and_plan_report_unenforced_limits_and_pinned_cert() {
    let fx = LocalProTestFixture::new();
    let pin = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let cmd = vec!["/bin/echo".to_owned(), "ok".to_owned()];

    let sb_val = fx
        .config(LocalProBackendV1::MacosSeatbelt, Some(pin))
        .validate()
        .unwrap();
    let sb_verdict = serde_json::to_value(build_validation_verdict(&sb_val)).unwrap();
    let sb_plan = plan_confined_execution_with_ambient_keys(&sb_val, &cmd, ["PATH"]).unwrap();
    let sb_plan_json = serde_json::to_value(&sb_plan).unwrap();
    for (label, doc) in [
        ("seatbelt verdict", &sb_verdict),
        ("seatbelt plan", &sb_plan_json),
    ] {
        let list = unenforced_list(doc, label);
        for expected in [
            "limits.memory_mb",
            "limits.pids_limit",
            "limits.tmpfs_mb",
            "limits.cpu_cores",
            "hector_channel.pinned_server_sha256",
        ] {
            assert!(
                list.iter().any(|x| x == expected),
                "CLDB-188: {label} missing unenforced entry `{expected}` (got {list:?})"
            );
        }
    }

    let bw_val = fx
        .config(LocalProBackendV1::LinuxBubblewrap, None)
        .validate()
        .unwrap();
    let bw_verdict = serde_json::to_value(build_validation_verdict(&bw_val)).unwrap();
    let bw_list = unenforced_list(&bw_verdict, "bubblewrap verdict");
    assert!(bw_list.contains(&"limits.pids_limit".to_owned()));
    assert!(bw_list.contains(&"limits.cpu_cores".to_owned()));
    assert!(
        !bw_list.contains(&"limits.memory_mb".to_owned()),
        "CLDB-188: bubblewrap enforces memory_mb via RLIMIT_AS and should not mark it unenforced"
    );
    assert!(
        !bw_list.contains(&"limits.tmpfs_mb".to_owned()),
        "CLDB-188: bubblewrap enforces tmpfs_mb via --size/--tmpfs and should not mark it unenforced"
    );
    assert!(!bw_list.contains(&"hector_channel.pinned_server_sha256".to_owned()));

    let dk_nopin = fx
        .config(LocalProBackendV1::DockerRootless, None)
        .validate()
        .unwrap();
    let dk_nopin_verdict = serde_json::to_value(build_validation_verdict(&dk_nopin)).unwrap();
    assert!(
        unenforced_list(&dk_nopin_verdict, "docker verdict without pin").is_empty(),
        "CLDB-188: DockerRootless enforces all resource limits; limits_not_enforced must be empty when pin is None"
    );
    let dk_plan_nopin =
        plan_confined_execution_with_ambient_keys(&dk_nopin, &cmd, ["PATH"]).unwrap();

    let dk_pin = fx
        .config(LocalProBackendV1::DockerRootless, Some(pin))
        .validate()
        .unwrap();
    let dk_pin_verdict = serde_json::to_value(build_validation_verdict(&dk_pin)).unwrap();
    assert_eq!(
        unenforced_list(&dk_pin_verdict, "docker verdict with pin"),
        vec!["hector_channel.pinned_server_sha256".to_owned()]
    );
    let dk_plan_pin = plan_confined_execution_with_ambient_keys(&dk_pin, &cmd, ["PATH"]).unwrap();
    assert_ne!(
        dk_plan_nopin.plan_sha256, dk_plan_pin.plan_sha256,
        "CLDB-188: plan_sha256 must reflect limits_not_enforced when pinned_server_sha256 is set"
    );
}
