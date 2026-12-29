use super::*;
use serde_json::{Map, Value, json};
use std::path::Path;

fn parse_runtimeclass_yaml(raw: &str) -> (Option<String>, Map<String, Value>) {
    let mut handler = None;
    let mut node_selector = Map::new();
    let mut in_scheduling = false;
    let mut in_node_selector = false;
    let mut ns_indent = 0usize;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if indent == 0 {
            in_scheduling = trimmed == "scheduling:";
            in_node_selector = false;
            if let Some(rest) = trimmed.strip_prefix("handler:") {
                handler = Some(rest.trim().trim_matches('"').to_owned());
            }
            continue;
        }
        if in_scheduling && trimmed == "nodeSelector:" {
            in_node_selector = true;
            ns_indent = indent;
            continue;
        }
        if in_node_selector {
            if indent <= ns_indent {
                in_node_selector = false;
            } else if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().trim_matches('"').to_owned();
                let val = v.trim().trim_matches('"').to_owned();
                node_selector.insert(key, Value::String(val));
            }
        }
    }
    (handler, node_selector)
}

fn sample_gvisor_pod() -> Value {
    json!({
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": "aig-session-cldb185",
            "namespace": "ai-guard",
            "labels": {
                "app.kubernetes.io/managed-by": "ai-guard"
            }
        },
        "spec": {
            "runtimeClassName": "gvisor",
            "automountServiceAccountToken": false,
            "hostNetwork": false,
            "hostPID": false,
            "hostIPC": false,
            "restartPolicy": "Never",
            "containers": [{
                "name": "worker",
                "image": "registry.k8s.home.arpa/dev/unleash@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "stdin": false,
                "tty": false
            }]
        }
    })
}

#[test]
fn cldb_185_shipped_gvisor_runtimeclass_does_not_break_validate_admitted() {
    let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("deploy/kubernetes/homelab/talos-gvisor-patch/runtimeclass-gvisor.yaml");
    let raw = std::fs::read_to_string(&manifest_path).expect("read runtimeclass-gvisor.yaml");
    let (handler, rc_node_selector) = parse_runtimeclass_yaml(&raw);

    assert_eq!(
        handler.as_deref(),
        Some("runsc"),
        "CLDB-185: shipped gVisor RuntimeClass must keep handler: runsc"
    );

    let requested = sample_gvisor_pod();
    let mut admitted = requested.clone();
    if !rc_node_selector.is_empty() {
        admitted["spec"]["nodeSelector"] = Value::Object(rc_node_selector.clone());
    }

    validate_admitted(&requested, &admitted).expect(
        "CLDB-185: shipped runtimeclass-gvisor.yaml scheduling.nodeSelector makes validate_admitted reject every gVisor session Pod with ProfileChanged",
    );

    let mut tampered = requested.clone();
    tampered["spec"]["nodeSelector"] = json!({ "untrusted-node": "true" });
    assert_eq!(
        validate_admitted(&requested, &tampered),
        Err(KubernetesError::PreflightProfileChanged),
        "CLDB-185: unexpected server-injected nodeSelector must remain refused fail-closed"
    );
}
