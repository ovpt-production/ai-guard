use super::*;
use crate::policy::Policy;
use std::collections::BTreeMap;

fn make_input(action_kind: &str, verb: &str, resources: Vec<String>) -> NormalizedEvaluateInput {
    let count = resources.len() as u64;
    NormalizedEvaluateInput {
        request_id: "req-cldb-187".into(),
        authorization_evaluation_id: "eval-cldb-187".into(),
        action_id: "act-cldb-187".into(),
        action_kind: action_kind.into(),
        verb: verb.into(),
        subject_kind: "agent".into(),
        principal_id: "agent:unleash".into(),
        cause_ref: "mission:1".into(),
        invocation_id: None,
        attempt_id: None,
        replay_worker_id: None,
        agent_id: Some("unleash".into()),
        mission_id: None,
        role_id: None,
        role_version: None,
        skill_id: None,
        skill_version: None,
        target_scope: "workspace".into(),
        project_id: None,
        data_workspace_id: None,
        data_workspace_slug: None,
        persistent_workspace_id: None,
        persistent_workspace_owner: None,
        resources,
        resource_count: count,
        policy_digest: "sha256:0000".into(),
        intent_digest: "sha256:1111".into(),
        action_deadline_ms: 9_999_999,
        isolation_mode: "strict".into(),
        require_process_confinement: false,
        required_capabilities: Vec::new(),
        approval_resolution: None,
        attributes: BTreeMap::new(),
        canonical_request_hash: "sha256:2222".into(),
    }
}

#[test]
fn cldb_187_adding_denied_path_keeps_builtin_secret_refusals() {
    let base_policy = Policy::default();
    for json_rules in [
        r#"{"denied_paths": ["/workspace/archive"]}"#,
        r#"{"denied_paths": ["/etc"]}"#,
    ] {
        let rules: GuardV1PolicyRules = serde_json::from_str(json_rules).unwrap();
        rules.validate().unwrap();
        for secret_path in [
            "/workspace/.env",
            "/root/.ssh/id_rsa",
            "/workspace/.aws/credentials",
            "/etc/shadow",
            "/var/run/docker.sock",
        ] {
            let input = make_input("local_read", "read", vec![format!("path:{secret_path}")]);
            let out = evaluate_static(&input, &rules, &base_policy, 1_000);
            assert_eq!(
                out.decision,
                WireGuardDecision::Deny,
                "CLDB-187: built-in denied path `{secret_path}` became {:?} when JSON set {json_rules}",
                out.decision
            );
        }
    }

    let custom_rules: GuardV1PolicyRules =
        serde_json::from_str(r#"{"denied_paths": ["/workspace/archive"]}"#).unwrap();
    let archive_in = make_input(
        "local_read",
        "read",
        vec!["path:/workspace/archive/notes.txt".into()],
    );
    assert_eq!(
        evaluate_static(&archive_in, &custom_rules, &base_policy, 1_000).decision,
        WireGuardDecision::Deny,
        "CLDB-187: custom denied_paths entry must also be enforced"
    );
    let ok_in = make_input(
        "local_read",
        "read",
        vec!["path:/workspace/src/main.rs".into()],
    );
    assert_eq!(
        evaluate_static(&ok_in, &custom_rules, &base_policy, 1_000).decision,
        WireGuardDecision::Allow,
        "CLDB-187: normal workspace file read must stay allowed"
    );
}

#[test]
fn cldb_187_adding_denied_executable_keeps_builtin_refusals() {
    let base_policy = Policy::default();
    let rules: GuardV1PolicyRules =
        serde_json::from_str(r#"{"denied_executables": ["python3"]}"#).unwrap();
    rules.validate().unwrap();

    for exe in ["kubectl", "chroot", "socat", "chmod", "nc", "python3"] {
        let mut input = make_input("process_exec", "exec", vec![format!("path:/usr/bin/{exe}")]);
        input.attributes.insert("executable".into(), exe.into());
        let out = evaluate_static(&input, &rules, &base_policy, 1_000);
        assert_eq!(
            out.decision,
            WireGuardDecision::Deny,
            "CLDB-187: denied executable `{exe}` lost hard Deny (got {:?}) when JSON specified denied_executables",
            out.decision
        );
    }

    let mut cargo_in = make_input("process_exec", "exec", vec!["path:/usr/bin/cargo".into()]);
    cargo_in
        .attributes
        .insert("executable".into(), "cargo".into());
    assert_ne!(
        evaluate_static(&cargo_in, &rules, &base_policy, 1_000).decision,
        WireGuardDecision::Deny,
        "CLDB-187: allowed executable `cargo` must not be denied"
    );
}
