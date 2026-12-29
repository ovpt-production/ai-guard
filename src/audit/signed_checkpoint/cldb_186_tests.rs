use super::*;
use clap::Parser;
use std::path::Path;

#[derive(Parser)]
struct ContainerInitCliBridge {
    #[command(flatten)]
    init: crate::container_init::ContainerInitArgs,
}

fn extract_yaml_list_blocks(yaml: &str, key: &str) -> Vec<Vec<String>> {
    let lines: Vec<&str> = yaml.lines().collect();
    let mut out = Vec::new();
    let needle = format!("{key}:");
    for (idx, line) in lines.iter().enumerate() {
        if line.trim() != needle {
            continue;
        }
        let base_indent = line.len() - line.trim_start().len();
        let mut items = Vec::new();
        for next in lines.iter().skip(idx + 1) {
            let trimmed = next.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let ind = next.len() - next.trim_start().len();
            if ind <= base_indent {
                break;
            }
            if let Some(rest) = trimmed.strip_prefix("- ") {
                items.push(rest.trim().trim_matches('"').trim_matches('\'').to_owned());
            }
        }
        if !items.is_empty() {
            out.push(items);
        }
    }
    out
}

#[test]
fn cldb_186_audit_anchor_cronjob_commands_parse_against_real_cli() {
    let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR")).join(
        "deploy/kubernetes/homelab/components/audit-anchor-cronjob/audit-anchor-cronjob.yaml",
    );
    let raw = std::fs::read_to_string(&manifest_path).expect("read audit-anchor-cronjob.yaml");

    // M299-B2 zero-shell invariant: non-comment YAML must never invoke /bin/sh or /bin/bash.
    let body: String = raw
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n");
    for forbidden in ["/bin/sh", "/bin/bash", "sh -c"] {
        assert!(
            !body.contains(forbidden),
            "CLDB-186 + M299-B2: audit-anchor-cronjob.yaml must be distroless zero-shell (found `{forbidden}`)"
        );
    }

    let invocations: Vec<Vec<String>> = extract_yaml_list_blocks(&raw, "command")
        .into_iter()
        .filter(|argv| argv.first().map(String::as_str) == Some("ai-guard-audit-checkpoint"))
        .collect();
    assert!(
        !invocations.is_empty(),
        "CLDB-186: audit-anchor-cronjob.yaml must invoke ai-guard-audit-checkpoint"
    );

    let mut saw_create = false;
    let mut saw_anchor_advance = false;
    for argv in &invocations {
        let parsed = Cli::try_parse_from(argv).unwrap_or_else(|err| {
            panic!(
                "CLDB-186: shipped audit-anchor-cronjob.yaml command {:?} rejected by real ai-guard-audit-checkpoint CLI: {err}",
                argv
            )
        });
        match parsed.command {
            Command::Create(_) => saw_create = true,
            Command::Anchor(AnchorCommand::Advance { .. }) => saw_anchor_advance = true,
            _ => {}
        }
    }

    assert!(
        saw_create,
        "CLDB-186: audit-anchor-cronjob.yaml must schedule `ai-guard-audit-checkpoint create` before advancing the anchor"
    );
    assert!(
        saw_anchor_advance,
        "CLDB-186: audit-anchor-cronjob.yaml must schedule `ai-guard-audit-checkpoint anchor advance`"
    );

    // Also verify the zero-shell atomic publisher container invokes `container-init sync-file --once --optional`.
    let publish_args: Vec<Vec<String>> = extract_yaml_list_blocks(&raw, "args")
        .into_iter()
        .filter(|argv| argv.first().map(String::as_str) == Some("container-init"))
        .collect();
    assert_eq!(
        publish_args.len(),
        1,
        "CLDB-186: audit-anchor-cronjob.yaml must schedule atomic `container-init sync-file` publication container"
    );
    ContainerInitCliBridge::try_parse_from(publish_args[0].iter().map(String::as_str))
        .expect("CLDB-186: audit-anchor-publish container-init args must parse via real ContainerInitArgs CLI");

    for required in [
        "automountServiceAccountToken: false",
        "enableServiceLinks: false",
        "runAsNonRoot: true",
        "readOnlyRootFilesystem: true",
        "allowPrivilegeEscalation: false",
        "drop: [\"ALL\"]",
        "ephemeral-storage:",
        "ai-guard-audit-anchor",
        "ai-guard-audit-checkpoints",
        "ai-guard-audit-signing-key",
    ] {
        assert!(
            raw.contains(required),
            "CLDB-186: audit-anchor-cronjob.yaml missing required setting `{required}`"
        );
    }
}
