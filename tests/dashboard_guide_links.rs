//! Public guide links to the dashboard and acceptance handoffs, checked offline.
use regex::Regex;
use std::{fs, path::Path};

#[test]
fn dashboard_sources_and_handoff_sections_resolve() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let links = Regex::new(r"\]\(([^ )#]+)(?:#([^ )]+))?\)").unwrap();
    let mut broken = Vec::new();
    for guide in [
        "docs/engineering/EGRESS_CONTROL.md",
        "docs/engineering/EGRESS_SOFTWARE.md",
        "docs/engineering/EGRESS_SOFTWARE.fr.md",
        "docs/engineering/ADR_UNIVERSAL_EXECUTION_V2.md",
        "docs/engineering/WORK_TRACKING.md",
        "docs/progress.md",
        "docs/setup/kubernetes/HA.md",
        "docs/setup/kubernetes/HA.fr.md",
    ] {
        let path = root.join(guide);
        let text = fs::read_to_string(&path).unwrap();
        for link in links.captures_iter(&text) {
            let file = &link[1];
            if file.starts_with("http://") || file.starts_with("https://") {
                continue;
            }
            let dest = path.parent().unwrap().join(file);
            let valid = if file.contains("front/src/") {
                dest.is_file()
            } else if guide == "docs/setup/kubernetes/HA.md"
                || guide == "docs/setup/kubernetes/HA.fr.md"
            {
                dest.exists()
            } else {
                continue;
            };
            if !valid {
                broken.push(format!("{guide} → {}", &link[0]));
            }
        }
    }
    assert!(broken.is_empty(), "{}", broken.join("\n"));
}
