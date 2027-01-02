"""Offline branch tests against the checked-out AI-Guard Rust code: catalogue.

Run from repository root with a prebuilt target/debug/deps (or set
M338_DEPS to your equivalent locked dependency directory). RUSTC may point
to an explicit rustc. Set M338_LLVM to the installed LLVM tools directory
and M338_REPORT to an existing empty directory for optional branch reports.

Projection contract: source text at every selected span is copied unchanged
with the same UTF-8 bytes, lines and columns. Unused rows are blank. Adapters
only supply data types, parameters, returns, local databases and fixtures.
Coverage excludes any location outside those unchanged spans.
"""
from pathlib import Path
import csv
import hashlib
import json
import os
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DEPS = Path(os.environ.get("M338_DEPS", Path(os.environ.get("CARGO_TARGET_DIR", ROOT/"target"))/"debug/deps")).resolve()
RUSTC = os.environ.get("RUSTC", "rustc")
LLVM = os.environ.get("M338_LLVM")
REPORT = os.environ.get("M338_REPORT")
ranges = {}


def project(work, path, keep, inserts=None):
    raw = (ROOT/path).read_bytes().decode("utf-8").splitlines(keepends=True)
    in_use = {n for a,b in keep for n in range(a,b+1)}
    assert max(in_use) <= len(raw), path
    lines = [text if i in in_use else "\n" for i,text in enumerate(raw,1)]
    for n,text in (inserts or {}).items():
        assert n not in in_use and "\n" not in text
        lines[n-1] = text + "\n"
    dest = work/path
    dest.parent.mkdir(parents=True,exist_ok=True)
    dest.write_bytes("".join(lines).encode("utf-8"))
    projected = dest.read_bytes().decode("utf-8").splitlines(keepends=True)
    assert all(raw[n-1] == projected[n-1] for n in in_use)
    if path not in SUPPORT:
        ranges[path] = keep


SUPPORT = []
DEPS_NEEDED = ['serde', 'serde_json', 'tokio']
SPANS = {'src/api/human/enterprise_governance.rs': [(42, 43),
                                            (49, 56),
                                            (333, 343),
                                            (1046, 1105),
                                            (1128, 1238),
                                            (1275, 1288),
                                            (1361, 1418)],
 'src/audit/human/enterprise_governance.rs': [(31, 31)],
 'src/api/ai_assistant.rs': [(358, 386)],
 'src/api/human/policy_tools.rs': [(180, 195), (662, 796)]}
ADAPTERS = {'src/api/human/enterprise_governance.rs': {1274: 'async fn read_model_chunks(mut '
                                                  'resp:Reply)->Option<ParsedModelsCatalog>{',
                                            1360: 'fn '
                                                  'combine(live:Option<ParsedModelsCatalog>,xai_live:Option<ParsedModelsCatalog>,xai_configured:bool)->Combination{',
                                            1419: 'Combination{source,has_live,truncated,total_discovered,merged,mixed_with_builtin}}'},
 'src/api/ai_assistant.rs': {357: 'impl Assistant {', 387: '}'}}
MODULES = {}

def sources(work):
    for path, spans in SPANS.items():
        project(work, path, spans, ADAPTERS.get(path))
    for path, content in MODULES.items():
        dst = work/path
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(content)


def extern(name):
    libs = list(DEPS.glob("lib"+name+"-*.rlib"))
    manual = os.environ.get("M338_LIB_"+name.upper())
    if manual:
        assert Path(manual).resolve() in libs
        return str(Path(manual).resolve())
    if not libs:
        raise RuntimeError(f"No {name} rlib in {DEPS}")
    # An explicit override is supported for a multi-version cache.
    return str(max(libs, key=lambda p:p.stat().st_mtime_ns))


def measure(work, binary, env):
    prof = work/"m338.profdata"
    subprocess.run([Path(LLVM)/"llvm-profdata","merge","-sparse",
                    *work.glob("*.profraw"),"-o",prof],cwd=work,check=True)
    obj = json.loads(subprocess.check_output([Path(LLVM)/"llvm-cov","export","-skip-functions",
                                              binary,"-instr-profile="+str(prof)],cwd=work))
    target = Path(REPORT)
    assert target.is_dir()
    with (target/"branches.csv").open("w",newline="") as stream:
        writer=csv.writer(stream)
        writer.writerow(["fichier","ligne","col","fin_ligne","fin_col","occ","issue","coups"])
        per_file={}
        for src in obj["data"][0]["files"]:
            p=Path(src["filename"])
            if not p.is_relative_to(work):
                continue
            path=str(p.relative_to(work))
            if path not in ranges:
                continue
            flags = []
            for n,b in enumerate(src["branches"]):
                if not any(a<=b[0] and b[2]<=z for a,z in ranges[path]):
                    continue
                for label,hits in [("vrai",b[4]),("faux",b[5])]:
                    writer.writerow([path,*b[:4],n,label,hits])
                    flags.append(hits>0)
            per_file[path]={"total":len(flags),"covered":sum(flags),
                            "sha256":hashlib.sha256((ROOT/path).read_bytes()).hexdigest(),
                            "ranges":ranges[path]}
    for path, spans in ranges.items():
        per_file.setdefault(path, {"total":0, "covered":0, "sha256":hashlib.sha256((ROOT/path).read_bytes()).hexdigest(), "ranges":spans})
    (target/"mesures.json").write_text(json.dumps(per_file,indent=2)+"\n")
    print("LLVM isolated product locations",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-catalogue-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work),"SQLITE_TMPDIR":str(work)}
        env["LLVM_PROFILE_FILE"]=str(work/"%m-%p.profraw")
        args=[RUSTC,"--edition=2024","--test",harness,"-L","dependency="+str(DEPS),"-o",binary]
        if LLVM:
            args.extend(["-C","instrument-coverage","-Zcoverage-options=branch"])
            env.update(RUSTC_BOOTSTRAP="1",LLVM_PROFILE_FILE=str(work/"%m-%p.profraw"))
        for dep in DEPS_NEEDED:
            args.extend(["--extern",dep+"="+extern(dep)])
        subprocess.run(args,cwd=work,env=env,check=True)
        status=subprocess.run([binary,"--test-threads=1","--format","pretty"],cwd=work,env=env)
        if LLVM:
            measure(work, binary, env)
        return status.returncode


RUST=r'''
#![allow(dead_code, unused_imports)]
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet, VecDeque};

struct Reply {
    ok: bool,
    chunks: VecDeque<Result<Vec<u8>, ()>>,
}
impl Reply {
    fn status(&self) -> &Self {
        self
    }
    fn is_success(&self) -> bool {
        self.ok
    }
    async fn chunk(&mut self) -> Result<Option<Vec<u8>>, ()> {
        self.chunks.pop_front().transpose()
    }
}
struct Assistant {
    model: String,
    provider_kind: String,
}
include!("src/api/ai_assistant.rs");
struct LocalModel(Option<String>);
impl LocalModel {
    fn local_model_name(&self) -> Option<&str> {
        self.0.as_deref()
    }
}
struct GatewayState {
    ai_assistant: Option<Assistant>,
    jev: Option<LocalModel>,
}

mod enterprise_governance {
    use super::*;
    include!("src/audit/human/enterprise_governance.rs");
    include!("src/api/human/enterprise_governance.rs");
    struct Combination {
        source: &'static str,
        has_live: bool,
        truncated: bool,
        total_discovered: usize,
        mixed_with_builtin: bool,
        merged: BTreeMap<String, DiscoveredModelEntry>,
    }
    fn read(ok: bool, chunks: Vec<Result<Vec<u8>, ()>>) -> Option<ParsedModelsCatalog> {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(read_model_chunks(Reply {
                ok,
                chunks: chunks.into(),
            }))
    }
    fn catalogue(p: &str, n: usize) -> Option<ParsedModelsCatalog> {
        let input = (0..n)
            .map(|i| json!({"id":format!("{p}-{i}"),"provider":p}))
            .collect::<Vec<_>>();
        read(
            true,
            vec![Ok(json!({"data":input}).to_string().into_bytes())],
        )
    }
    fn rows(v: Value) -> Option<ParsedModelsCatalog> {
        read(true, vec![Ok(v.to_string().into_bytes())])
    }
    fn live(c: &Combination) -> usize {
        c.merged
            .values()
            .filter(|v| v.model_source == "live_discovered")
            .count()
    }
    #[test]
    fn chunks_split_inside_non_ascii_names_keep_original_byte_limit() {
        let bytes = br#"{"models":[{"id":"luna","display_name":"#;
        let mut input = bytes.to_vec();
        input.extend_from_slice("\"Café ☕\"}]}".as_bytes());
        for split in 0..=input.len() {
            let data = read(
                true,
                vec![Ok(input[..split].to_vec()), Ok(input[split..].to_vec())],
            )
            .unwrap();
            assert_eq!(data.entries[0].display_name, "Café ☕");
        }
        input.resize(MAX_MODELS_CATALOG_BYTES, b' ');
        assert_eq!(
            read(true, vec![Ok(input.clone())]).unwrap().entries.len(),
            1
        );
        assert!(read(true, vec![Ok(input), Ok(vec![b' '])]).is_none());
    }
    #[test]
    fn failed_chunk_and_empty_results_never_create_a_live_catalogue() {
        let data = br#"{"data":[{"id":"luna"}]}"#.to_vec();
        assert!(read(false, vec![Ok(data.clone())]).is_none());
        assert!(read(true, vec![Ok(data), Err(())]).is_none());
        assert!(read(true, vec![Ok(b"{".to_vec())]).is_none());
        for v in [
            json!({"data":[]}),
            json!({}),
            json!({"models":"unavailable"}),
            json!({"data":[null,{},{"id":""},{"id":"bad id"},{"id":"x".repeat(129)}]}),
        ] {
            assert!(rows(v).is_none());
        }
        let fallback = combine(None, None, false);
        assert_eq!(fallback.source, "sovereign_catalog_fallback");
        assert_eq!((fallback.total_discovered, fallback.merged.len()), (0, 1));
        assert!(!fallback.has_live && !fallback.truncated && !fallback.mixed_with_builtin);
        assert_eq!(
            fallback.merged[DEFAULT_ENTERPRISE_MODEL_ID].display_name,
            "Astra 6.3"
        );
    }
    #[test]
    fn rd019_case_insensitive_merge_preserves_a_single_default_and_prefers_the_live_label() {
        let c = combine(
            rows(json!({"models":[{"id":"ASTRA-6.3","name":"Live label"}]})),
            None,
            false,
        );
        assert_eq!(c.merged.len(), 1);
        let default = &c.merged[DEFAULT_ENTERPRISE_MODEL_ID];
        assert_eq!(default.display_name, "Live label");
        assert_eq!(default.model_source, "live_discovered");
        assert!(!c.mixed_with_builtin);
    }
    #[test]
    fn rd020_duplicates_do_not_consume_the_live_limit_before_or_after_it() {
        let mut ids = vec![json!({"id":"gpt-6-luna"}); 128];
        ids.push(json!({"id":"gemini-3.5-flash-lite"}));
        ids.push(json!({"id":"  GPT-6-luna  "}));
        let c = combine(rows(json!({"models":ids})), None, false);
        assert_eq!(c.total_discovered, 2);
        assert!(c.merged.contains_key("gemini-3.5-flash-lite"));
        assert!(!c.truncated);
        let mut ids = (0..128)
            .map(|i| json!({"id":format!("demo-{i}")}))
            .collect::<Vec<_>>();
        ids.push(json!({"id":"Demo-0"}));
        let d = rows(json!({"models":ids})).unwrap();
        assert_eq!(d.total_discovered, 128);
        assert!(!d.truncated);
        ids.push(json!({"id":"final"}));
        ids.push(json!({"id":"FINAL"}));
        let e = rows(json!({"models":ids})).unwrap();
        assert!(e.truncated);
        assert_eq!((e.total_discovered, e.entries.len()), (129, 128));
    }
    #[test]
    fn rd021_case_and_whitespace_never_reactivate_an_inactive_model() {
        for (status, expected) in [
            ("inactive", "inactive"),
            (" InActive ", "inactive"),
            ("disabled", "inactive"),
            ("PREVIEW", "preview"),
            ("deprecated ", "deprecated"),
            (" Active ", "active"),
            ("  ", "active"),
        ] {
            let d = rows(json!({"models":[{"id":"claude-haiku-5-5","status":status}]})).unwrap();
            assert_eq!(d.entries.len(), 1);
            assert_eq!(d.entries[0].status, expected);
        }
    }
    #[test]
    fn declared_context_and_features_keep_their_own_fallback_markers() {
        let a=rows(json!({"data":[
        {"id":"a", "provider":"   ", "display_name":"  ", "capabilities":[0,"","  code  ","é","a".repeat(33)], "context_window":1023},
        {"id":"b", "provider":"z".repeat(129), "display_name":"z".repeat(129), "capabilities":[], "context_window":1024},
        {"id":"c", "name":"Name", "owned_by":"Lab", "capabilities":vec!["tools";17],"context_window":4294967296_u64},
        {"id":"ASTRA-6.3","name":"\t","context_window":4294967295_u64}
    ]})).unwrap();
        let entries = &a.entries;
        assert_eq!(entries[0].capabilities, ["code"]);
        assert!(entries[0].capabilities_declared && !entries[0].context_window_declared);
        assert_eq!(entries[0].context_window, 200000);
        assert_eq!(entries[1].display_name, "b");
        assert!(!entries[1].capabilities_declared && entries[1].context_window_declared);
        assert_eq!(entries[1].context_window, 1024);
        assert_eq!(entries[2].display_name, "Name");
        assert_eq!(entries[2].provider, "Lab");
        assert_eq!(entries[2].capabilities.len(), 16);
        assert!(!entries[2].context_window_declared);
        assert_eq!(entries[3].display_name, "Astra 6.3");
        assert_eq!(entries[3].context_window, u32::MAX);
    }
    #[test]
    fn either_upstream_alone_preserves_counts_limit_and_truncation() {
        for n in [1, 127, 128, 129, 130] {
            for first in [true, false] {
                let c = if first {
                    combine(catalogue("a", n), None, false)
                } else {
                    combine(None, catalogue("b", n), true)
                };
                assert_eq!(
                    c.source,
                    if first {
                        "c14_gateway_live"
                    } else {
                        "xai_gateway_live"
                    }
                );
                assert_eq!(c.total_discovered, n);
                assert_eq!(c.truncated, n > 128);
                assert_eq!(live(&c), n.min(128));
                assert!(c.mixed_with_builtin);
            }
        }
        let c = combine(None, None, true);
        assert_eq!(c.merged.len(), 6);
        assert!(c.merged.contains_key(XAI_DEFAULT_MODEL));
        assert!(!c.mixed_with_builtin);
    }
    #[test]
    fn f001_two_disjoint_live_catalogues_must_never_show_more_live_models_than_discovered() {
        let c = combine(catalogue("first", 1), catalogue("other", 2), true);
        assert_eq!(live(&c), 3);
        assert_eq!(
            c.total_discovered,
            live(&c),
            "one + two distinct live models, source={}, displayed={}, reported={}",
            c.source,
            live(&c),
            c.total_discovered
        );
    }
    #[test]
    fn f002_the_second_live_catalogue_cannot_hide_its_own_truncation() {
        let c = combine(catalogue("first", 1), catalogue("other", 129), true);
        assert!(c.merged.contains_key("other-127"));
        assert!(!c.merged.contains_key("other-128"));
        assert!(
            c.truncated,
            "second source supplied 129 distinct entries, only 128 kept, response truncated={}",
            c.truncated
        );
    }
    #[test]
    fn f003_an_unlabelled_model_from_the_second_source_must_not_be_attributed_to_the_first() {
        let id = XAI_DEFAULT_MODEL;
        let fallback = combine(None, None, true);
        assert_eq!(fallback.merged[id].provider, "xAI (Grok)");
        let live = combine(None, rows(json!({"data":[{"id":id}]})), true);
        assert_eq!(live.source, "xai_gateway_live");
        assert_ne!(
            live.merged[id].provider, "OVPT Cloud (C14)",
            "the first source returned nothing, the second source owns {id}"
        );
    }
    #[test]
    fn explicitly_named_upstream_preserves_a_live_label_over_the_builtin() {
        let id = XAI_DEFAULT_MODEL;
        let c = combine(
            None,
            rows(json!({"data":[{"id":id,"owned_by":"xAI","name":"Live Grok"}]})),
            true,
        );
        assert_eq!(c.merged[id].provider, "xAI");
        assert_eq!(c.merged[id].display_name, "Live Grok");
        assert_eq!(c.merged[id].model_source, "live_discovered");
    }
}
mod capabilities {
    use super::*;
    use serde::Serialize;
    include!("src/api/human/policy_tools.rs");
    #[test]
    fn rd006_the_cap_is_enforced_after_trimming_duplicates_and_defaults() {
        for n in [0, 1, 62, 63, 64, 65, 66] {
            let mut names: Vec<_> = (0..n).map(|i| format!("worker:{i}")).collect();
            names.insert(0, " ".into());
            names.insert(0, "z".repeat(257));
            if n > 0 {
                names.insert(0, " worker:0   ".into());
            }
            let rows = build_worker_images(&names);
            assert_eq!(rows.len(), (n + 2).min(64));
            assert_eq!(
                rows.iter().filter(|r| r.source == "configured").count(),
                n.min(64)
            );
            assert!(
                rows.iter()
                    .enumerate()
                    .take(n)
                    .all(|(i, r)| r.image == format!("worker:{i}"))
            );
        }
        let rows = build_worker_images(&["agentsandbox-worker:local".into()]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].source, "configured");
    }
    #[test]
    fn rd007_image_titles_are_bounded_without_modifying_the_catalogue_reference() {
        for title in [
            "a".repeat(141),
            "b".repeat(142),
            format!("{}🚀fin", "x".repeat(139)),
            "a".repeat(256),
        ] {
            let r = build_worker_images(&[title.clone()]);
            assert_eq!(r[0].image, title);
            assert!(r[0].label.encode_utf16().count() <= 160);
            if title.len() <= 141 {
                assert!(r[0].label.ends_with(&format!("{title})")));
            } else {
                assert!(r[0].label.ends_with("…)"));
            }
        }
    }
    #[test]
    fn rd009_remote_and_local_model_names_keep_distinct_origins() {
        for (kind, m, backend, expected) in [
            (None, "", None, vec!["qwen2.5-coder:3b"]),
            (
                Some("openai-compatible"),
                "gpt-6-luna",
                None,
                vec!["qwen2.5-coder:3b"],
            ),
            (
                Some("local-openai"),
                "local-a",
                Some("local-a"),
                vec!["local-a"],
            ),
            (
                Some("local-openai"),
                "local-a",
                Some("local-b"),
                vec!["local-a", "local-b"],
            ),
            (
                Some("openai-compatible"),
                "gpt-6-luna",
                Some("local-b"),
                vec!["local-b"],
            ),
        ] {
            let state = GatewayState {
                ai_assistant: kind.map(|p| Assistant {
                    model: m.into(),
                    provider_kind: p.into(),
                }),
                jev: backend.map(|n| LocalModel(Some(n.into()))),
            };
            for xai in [false, true] {
                let c = build_ai_providers(&state, xai);
                assert_eq!(
                    c.iter().find(|r| r.id == "local_openai").unwrap().models,
                    expected
                );
                assert!(
                    c.iter()
                        .filter(|r| r.client == "codex")
                        .all(|r| r.models[0] == "gpt-6-luna")
                );
                assert!(
                    c.iter()
                        .filter(|r| r.client == "claude_code")
                        .all(|r| r.models[0] == "claude-haiku-5-5")
                );
                assert_eq!(xai, c.iter().any(|r| r.id == "xai"));
                if xai {
                    assert_eq!(
                        c.last().unwrap().models,
                        enterprise_governance::XAI_SUGGESTED_MODELS
                    );
                }
            }
        }
    }
}

#[test]
fn rd008_a_109_character_model_identifier_fits_the_provider_label_without_mutating_the_id() {
    let source = Assistant {
        provider_kind: "openai-compatible".into(),
        model: "m".repeat(109),
    };
    let label = source.provider_label();
    assert_eq!(label.encode_utf16().count(), 128);
    assert!(label.ends_with("…)"));
    assert_eq!(source.model().len(), 109);
}
'''

if __name__ == '__main__':
    sys.exit(main())
