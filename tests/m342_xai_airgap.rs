//! M342: Airgap refuses api.x.ai; Local Pro forbidden-host list stays intact.

use agentsandbox::local_pro::egress::{
    FORBIDDEN_EXTERNAL_LLM_HOSTS, is_forbidden_external_llm_host,
};
use std::fs;
use std::path::{Path, PathBuf};

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = fs::read_dir(dir).unwrap_or_else(|err| panic!("read {}: {err}", dir.display()));
    for entry in entries {
        let entry = entry.expect("dir entry");
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else {
            out.push(path);
        }
    }
}

#[test]
fn m342_airgap_overlays_never_mention_api_x_ai() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    for rel in [
        "deploy/kubernetes/homelab/components/airgap-local-llm",
        "deploy/kubernetes/homelab/overlays/homelab-dev-airgap",
        "deploy/kubernetes/homelab/overlays/homelab-qa-airgap",
        "deploy/kubernetes/homelab/overlays/homelab-qa-airgap-demo",
    ] {
        collect_files(&root.join(rel), &mut files);
    }
    assert!(!files.is_empty(), "airgap manifests must exist");
    for path in files {
        let body = fs::read_to_string(&path).unwrap_or_default();
        assert!(
            !body.contains("api.x.ai"),
            "{} must not mention api.x.ai",
            path.display()
        );
    }
}

#[test]
fn m342_local_pro_and_forbidden_hosts_refuse_xai() {
    assert!(FORBIDDEN_EXTERNAL_LLM_HOSTS.contains(&"x.ai"));
    assert!(FORBIDDEN_EXTERNAL_LLM_HOSTS.contains(&"api.x.ai"));
    assert!(is_forbidden_external_llm_host("api.x.ai"));
    assert!(is_forbidden_external_llm_host("API.X.AI."));
}
