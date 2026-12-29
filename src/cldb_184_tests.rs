use clap::Parser;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

#[derive(Parser)]
struct ContainerInitCliBridge {
    #[command(flatten)]
    init: crate::container_init::ContainerInitArgs,
}

fn extract_init_container_block(yaml: &str, name: &str) -> Option<String> {
    let lines: Vec<&str> = yaml.lines().collect();
    let needle = format!("- name: {name}");
    let start = lines.iter().position(|l| l.trim() == needle)?;
    let indent = lines[start].len() - lines[start].trim_start().len();
    let mut end = lines.len();
    for (idx, line) in lines.iter().enumerate().skip(start + 1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let line_indent = line.len() - line.trim_start().len();
        if line_indent < indent || (line_indent == indent && trimmed.starts_with("- ")) {
            end = idx;
            break;
        }
    }
    Some(lines[start..end].join("\n"))
}

fn extract_args_from_block(block: &str) -> Vec<String> {
    let lines: Vec<&str> = block.lines().collect();
    let Some(idx) = lines.iter().position(|l| l.trim() == "args:") else {
        return Vec::new();
    };
    let base_indent = lines[idx].len() - lines[idx].trim_start().len();
    let mut out = Vec::new();
    for line in lines.iter().skip(idx + 1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let ind = line.len() - line.trim_start().len();
        if ind <= base_indent {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            out.push(rest.trim().trim_matches('"').trim_matches('\'').to_owned());
        }
    }
    out
}

#[test]
fn cldb_184_warm_pool_deployment_continuously_refreshes_projected_token_atomically() {
    let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("deploy/kubernetes/homelab/components/warm-pool-controller/deployment.yaml");
    let raw =
        fs::read_to_string(&manifest_path).expect("read warm-pool-controller deployment.yaml");

    let refresher = extract_init_container_block(&raw, "refresh-sa-token").expect(
        "CLDB-184: deployment.yaml must declare a native sidecar initContainer `refresh-sa-token` instead of copying the projected SA token only once",
    );
    assert!(
        refresher
            .lines()
            .any(|line| line.trim() == "restartPolicy: Always"),
        "CLDB-184: refresh-sa-token must set `restartPolicy: Always` (Kubernetes native sidecar) so it stays alive to mirror kubelet SA token rotations"
    );
    assert!(
        !refresher.contains("/bin/sh") && !refresher.contains("/bin/bash"),
        "CLDB-184 + M299-B2: refresh-sa-token MUST be distroless zero-shell (no /bin/sh or /bin/bash)"
    );
    for required in [
        "allowPrivilegeEscalation: false",
        "readOnlyRootFilesystem: true",
        "drop: [\"ALL\"]",
        "ephemeral-storage:",
        "name: kube-api-access",
        "mountPath: /var/run/secrets/kubernetes.io/serviceaccount",
        "name: private-inputs",
        "mountPath: /run/warm-pool-private",
    ] {
        assert!(
            refresher.contains(required),
            "CLDB-184: refresh-sa-token sidecar missing required PSS/mount entry `{required}`"
        );
    }

    let manifest_args = extract_args_from_block(&refresher);
    assert_eq!(
        manifest_args.first().map(String::as_str),
        Some("container-init"),
        "CLDB-184: refresh-sa-token must invoke `container-init sync-file`, got {manifest_args:?}"
    );
    assert_eq!(
        manifest_args.get(1).map(String::as_str),
        Some("sync-file"),
        "CLDB-184: refresh-sa-token must invoke `container-init sync-file`, got {manifest_args:?}"
    );
    assert!(
        manifest_args
            .iter()
            .any(|a| a == "/var/run/secrets/kubernetes.io/serviceaccount/token")
            && manifest_args
                .iter()
                .any(|a| a == "/run/warm-pool-private/token"),
        "CLDB-184: refresh-sa-token must sync projected SA token into /run/warm-pool-private/token"
    );
    // Verify the exact manifest args parse through the real ContainerInitArgs CLI.
    ContainerInitCliBridge::try_parse_from(manifest_args.iter().map(String::as_str))
        .expect("CLDB-184: manifest args must parse via real ContainerInitArgs CLI");

    let tmp = tempfile::tempdir().unwrap();
    let sa_dir = tmp.path().join("sa");
    let priv_dir = tmp.path().join("priv");
    fs::create_dir_all(&sa_dir).unwrap();
    fs::create_dir_all(&priv_dir).unwrap();
    fs::set_permissions(&priv_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let sa_token = sa_dir.join("token");
    let priv_token = priv_dir.join("token");
    fs::write(&sa_token, "projected-sa-token-v1-0123456789abcdef").unwrap();
    fs::write(&priv_token, "projected-sa-token-v1-0123456789abcdef").unwrap();
    fs::set_permissions(&priv_token, fs::Permissions::from_mode(0o600)).unwrap();

    // Simulate kubelet atomic token rotation and run a single sync pass via the real CLI.
    fs::write(&sa_token, "projected-sa-token-v2-fedcba9876543210").unwrap();
    let mut single_pass_args: Vec<String> = manifest_args
        .into_iter()
        .map(|arg| {
            arg.replace(
                "/var/run/secrets/kubernetes.io/serviceaccount",
                &sa_dir.display().to_string(),
            )
            .replace("/run/warm-pool-private", &priv_dir.display().to_string())
        })
        .collect();
    single_pass_args.push("--once".to_owned());
    let parsed = ContainerInitCliBridge::try_parse_from(single_pass_args)
        .expect("CLDB-184: single-pass sync-file args must parse");
    crate::container_init::execute(parsed.init)
        .expect("CLDB-184: container-init sync-file --once must succeed");

    assert_eq!(
        fs::read_to_string(&priv_token).unwrap(),
        "projected-sa-token-v2-fedcba9876543210",
        "CLDB-184: rotated projected token must be atomically copied to private-inputs/token"
    );
    let mode = fs::symlink_metadata(&priv_token)
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        mode, 0o600,
        "CLDB-184: refreshed private token must stay mode 0600, got {:04o}",
        mode
    );
    let leftover_tmp: Vec<_> = fs::read_dir(&priv_dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
        .collect();
    assert!(
        leftover_tmp.is_empty(),
        "CLDB-184: temporary staging file must be atomically renamed into place, found {leftover_tmp:?}"
    );
}
