"""Offline branch tests against the checked-out AI-Guard Rust code: catalog.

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
import tomllib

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
DEPS_NEEDED = ['anyhow', 'serde', 'serde_json']
SPANS = {'src/build_identity.rs': [(1, 536)],
 'src/api.rs': [(655, 658), (667, 678), (708, 717), (748, 756)],
 'src/api/ai_assistant.rs': [(24, 39), (250, 259), (352, 386), (458, 503)],
 'src/api/human/policy_tools.rs': [(180, 195), (662, 796), (1026, 1030), (1037, 1038)]}
ADAPTERS = {'src/api.rs': {654: 'impl GatewayState {', 757: '}'},
 'src/api/ai_assistant.rs': {249: 'fn validate_model(config:&Config)->anyhow::Result<()>{',
                             260: 'Ok(())}',
                             351: 'impl AiAssistantClient {',
                             504: '}'},
 'src/api/human/policy_tools.rs': {1025: 'fn '
                                         'render_features(state:&GatewayState)->Features{Features{',
                                   1031: '}}',
                                   1036: 'fn render_catalog(state:&GatewayState)->Catalog{let '
                                         'xai_configured=false;Catalog{',
                                   1039: '}}'},
 'src/build_identity.rs': {537: 'pub fn compiler_pair(s:Option<&str>, '
                                'p:&str)->bool{version_matches(s,p)} pub fn '
                                'calendar(s:&str)->bool{valid_calver_version(s)} pub fn '
                                'accepted(s:&str)->bool{valid_version(s)}'}}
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
    print("LLVM business conditions (isolated):",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338d-rust-catalog-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work)}
        env["LLVM_PROFILE_FILE"]=str(work/"%m-%p.profraw")
        env.update(M338_SOURCE_ROOT=str(ROOT), CARGO_PKG_VERSION=tomllib.loads((ROOT/"Cargo.toml").read_text())["package"]["version"])
        for key in ("OVPT_RELEASE_TAG","AI_GUARD_VERSION","OVPT_BUILD_VERSION","AI_GUARD_BUILD_ID","OVPT_GIT_SHA","AI_GUARD_BUILD_REVISION"):
            env.pop(key, None)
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
use anyhow::ensure;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::ffi::OsString;
use std::sync::Arc;
#[path = "src/build_identity.rs"]
mod build_identity;
use build_identity::{
    BuildStatusV1, Component, DeploymentMode, early_output, resolve_product_version_from,
};
#[derive(Default)]
struct Settings {
    held_create_policy: Option<()>,
    session_reservation_policy: Option<()>,
    session_recovery_policy: Option<()>,
    session_control_recovery_policy: Option<()>,
    session_effect_policy: Option<()>,
}
struct Config {
    model: String,
    timeout_seconds: u64,
}
#[derive(Clone)]
struct AiAssistantClient {
    model: String,
    provider_kind: &'static str,
    disable_thinking: bool,
}
impl AiAssistantClient {
    fn sample(name: &str, kind: &'static str) -> Self {
        validate_model(&Config {
            model: name.to_owned(),
            timeout_seconds: 6,
        })
        .unwrap();
        Self {
            model: name.trim().to_owned(),
            provider_kind: kind,
            disable_thinking: false,
        }
    }
}
struct Local(Option<String>);
impl Local {
    fn local_model_name(&self) -> Option<&str> {
        self.0.as_deref()
    }
}
#[derive(Default)]
struct GatewayState {
    tenants: Vec<Settings>,
    aifm: Option<()>,
    explicit_deployment_mode: Option<DeploymentMode>,
    ai_assistant: Option<AiAssistantClient>,
    jev: Option<Local>,
    configured_worker_images: Arc<Vec<String>>,
}
include!("src/api.rs");
include!("src/api/ai_assistant.rs");
mod enterprise_governance {
    pub const XAI_SUGGESTED_MODELS: &[&str] = &[];
}
mod catalog {
    use super::*;
    include!("src/api/human/policy_tools.rs");
    #[derive(Serialize)]
    struct Features {
        ai_assistant_enabled: bool,
        ai_assistant_provider_label: Option<String>,
    }
    #[derive(Serialize)]
    struct Catalog {
        worker_images: Vec<CatalogWorkerImageV1>,
        ai_providers: Vec<CatalogAiProviderV1>,
    }
    pub fn frame(state: &GatewayState) -> Value {
        let mut features = json!({"guard_v1_enabled":false,"aifm_mode2_enabled":state.aifm.is_some(),"persistent_sessions_enabled":true,"multi_tenant_enabled":state.tenants.len()>1,"kubernetes_enabled":state.kubernetes_enabled()});
        features.as_object_mut().unwrap().extend(
            serde_json::to_value(render_features(state))
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
        let mut catalog = json!({"security_presets":[],"known_hosts":[],"roles":[],"tenants":[],"action_kinds":[]});
        catalog.as_object_mut().unwrap().extend(
            serde_json::to_value(render_catalog(state))
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
        json!({"version":1,"evaluated_at":"2027-01-01T10:00:00Z","deployment_mode":state.effective_deployment_mode(),"caller_role":"user","caller_capabilities":[],"features":features,"decision_engine":{"kind":"local","label":"local","selection_source":"default"},"catalog":catalog,"read_receipt":{"request_id":"7411b447-3f47-4f69-be51-69e201ae9e33","audit_event_id":"e9382a42-1fa0-4b80-a5f0-b1a27d272277","received_at":"2027-01-01T10:00:00Z"}})
    }
}
fn typescript(v: &Value) -> bool {
    // Node evaluates only the checked-out pure DTO parser, with the Rust result
    // passed over stdin. Import errors cannot be mistaken for contract rejections.
    use std::io::Write;
    use std::process::{Command, Stdio};
    let script = r#"import {readFileSync} from "node:fs";
import {parseHumanCapabilities} from "./front/src/capabilities-model.ts";
import {HumanContractError} from "./front/src/human-model.ts";
const input = JSON.parse(readFileSync(0,"utf8"));
try {process.stdout.write(JSON.stringify(parseHumanCapabilities(input)));}
catch (error) {if (!(error instanceof HumanContractError)) throw error; process.stdout.write("null");}"#;
    let mut child = Command::new("node")
        .current_dir(env!("M338_SOURCE_ROOT"))
        .args([
            "--disable-warning=ExperimentalWarning",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(v).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let parsed: Value = serde_json::from_slice(&output.stdout).unwrap();
    if parsed.is_null() {
        return false;
    }
    assert_eq!(parsed, *v);
    true
}
fn cloud(model: &str) -> GatewayState {
    GatewayState {
        ai_assistant: Some(AiAssistantClient::sample(model, "openai-compatible")),
        ..Default::default()
    }
}
fn images(n: usize) -> GatewayState {
    GatewayState::default().with_worker_images((0..n).map(|i| format!("worker-{i}:v1")).collect())
}
#[test]
fn configured_images_are_trimmed_deduplicated_and_keep_their_operator_order() {
    let s = GatewayState::default().with_worker_images(vec![
        "  b:r1  ".into(),
        "b:r1".into(),
        "a:r2".into(),
        " ".into(),
        "missing\nvalue".into(),
        "a".repeat(257),
        "agentsandbox-worker:local".into(),
    ]);
    let frame = catalog::frame(&s);
    let rows = frame["catalog"]["worker_images"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0]["image"], "b:r1");
    assert_eq!(rows[1]["image"], "a:r2");
    assert_eq!(rows[2]["source"], "configured");
    assert_eq!(rows[3]["source"], "default");
    assert!(typescript(&frame));
}
#[test]
fn rd006_a_sixty_third_configured_image_should_not_break_all_capabilities() {
    let ok = catalog::frame(&images(62));
    assert_eq!(ok["catalog"]["worker_images"].as_array().unwrap().len(), 64);
    assert!(typescript(&ok));
    let next = catalog::frame(&images(63));
    let count = next["catalog"]["worker_images"].as_array().unwrap().len();
    assert!(
        typescript(&next),
        "63 configured images produce {count} total options and a rejected capabilities response"
    );
}
#[test]
fn rd007_image_label_should_fit_the_ui_contract_for_a_valid_reference() {
    let prefix = "Image configurée ()".chars().count();
    let upper = 160 - prefix;
    let make = |n: usize| {
        catalog::frame(
            &GatewayState::default()
                .with_worker_images(vec![format!("repo/{}:v1", "a".repeat(n - 8))]),
        )
    };
    let ok = make(upper);
    assert_eq!(
        ok["catalog"]["worker_images"][0]["label"]
            .as_str()
            .unwrap()
            .encode_utf16()
            .count(),
        160
    );
    assert!(typescript(&ok));
    let larger = make(upper + 1);
    assert!(
        typescript(&larger),
        "{} byte ASCII image produces a {} character label",
        upper + 1,
        larger["catalog"]["worker_images"][0]["label"]
            .as_str()
            .unwrap()
            .encode_utf16()
            .count()
    );
}
#[test]
fn rd008_the_assistant_display_label_must_fit_the_wire_limit_for_a_valid_model_id() {
    let ok = cloud(&"m".repeat(108));
    let control = catalog::frame(&ok);
    assert_eq!(
        control["features"]["ai_assistant_provider_label"]
            .as_str()
            .unwrap()
            .len(),
        128
    );
    assert!(typescript(&control));
    let long = catalog::frame(&cloud(&"m".repeat(109)));
    assert!(
        typescript(&long),
        "accepted 109-character model produced {} characters in provider label",
        long["features"]["ai_assistant_provider_label"]
            .as_str()
            .unwrap()
            .len()
    );
}
#[test]
fn rd009_remote_model_must_not_appear_as_a_local_hint_without_a_local_backend() {
    let service = cloud("gpt-6-luna");
    let frame = catalog::frame(&service);
    assert!(typescript(&frame));
    assert_eq!(
        frame["features"]["ai_assistant_provider_label"],
        "openai-compatible (gpt-6-luna)"
    );
    let providers = frame["catalog"]["ai_providers"].as_array().unwrap();
    let local = providers.iter().find(|r| r["id"] == "local_openai");
    assert!(
        local.is_none_or(|r| !r["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m == "gpt-6-luna")),
        "remote assistant is advertised as a local model"
    );
}
#[test]
fn configured_local_models_keep_order_and_remove_duplicates() {
    for (assistant, other, expected) in [
        (Some("model-a"), Some("model-a"), vec!["model-a"]),
        (Some("model-a"), Some("model-b"), vec!["model-a", "model-b"]),
        (None, Some("model-b"), vec!["model-b"]),
        (Some("model-a"), None, vec!["model-a"]),
    ] {
        let s = GatewayState {
            ai_assistant: assistant.map(|m| AiAssistantClient::sample(m, "local-openai")),
            jev: Some(Local(other.map(str::to_string))),
            ..Default::default()
        };
        let frame = catalog::frame(&s);
        let p = frame["catalog"]["ai_providers"].as_array().unwrap();
        assert_eq!(p.len(), 5);
        for item in &p[0..2] {
            assert_eq!(item["models"][0], "claude-haiku-5-5");
        }
        for item in &p[2..4] {
            assert_eq!(item["models"][0], "gpt-6-luna");
        }
        assert_eq!(p[4]["models"], json!(expected));
        assert!(
            p.iter()
                .all(|r| r["label_fr"].as_str().is_some_and(|s| !s.is_empty())
                    && r["label_en"].as_str().is_some_and(|s| !s.is_empty()))
        );
    }
}
#[test]
fn body_serialization_round_trips_the_prompt_and_provider_specific_fields() {
    for (model, reasoning) in [
        ("gpt-6-luna", true),
        ("GPT-5-codex", true),
        ("o1", true),
        ("o3-mini", true),
        ("o4-mini", true),
        ("claude-haiku-5-5", false),
        ("gemini-3.5-flash-lite", false),
        ("local-model", false),
    ] {
        for disable in [true, false] {
            let a = AiAssistantClient::sample(model, "openai-compatible")
                .with_disable_thinking(disable);
            let prompt = "Rapport café\nLigne 2 🍵";
            let mut expected = json!({"model":model,"temperature":0,"stream":false,"response_format":{"type":"json_object"},"messages":[{"role":"system","content":SYSTEM_PROMPT},{"role":"user","content":prompt}]});
            if reasoning {
                expected["max_completion_tokens"] = json!(512);
                expected["reasoning_effort"] = json!("none");
            } else {
                expected["max_tokens"] = json!(512);
            }
            if disable {
                expected["chat_template_kwargs"] = json!({"enable_thinking":false});
            }
            assert_eq!(a.build_request_body(prompt), expected);
        }
    }
    for (m, t, ok) in [
        ("x", 0, false),
        ("x", 1, true),
        ("x", 12, true),
        ("x", 13, false),
        (" ", 6, false),
        ("ab\ncd", 6, false),
    ] {
        assert_eq!(
            validate_model(&Config {
                model: m.into(),
                timeout_seconds: t
            })
            .is_ok(),
            ok
        );
    }
    for n in [127, 128, 129] {
        assert_eq!(
            validate_model(&Config {
                model: "m".repeat(n),
                timeout_seconds: 6
            })
            .is_ok(),
            n <= 128
        );
    }
}
#[test]
fn explicit_edition_wins_while_runtime_detection_tracks_each_available_feature() {
    use DeploymentMode::*;
    for i in 0..=7 {
        let mut t = Settings::default();
        match i {
            1 => t.held_create_policy = Some(()),
            2 => t.session_reservation_policy = Some(()),
            3 => t.session_recovery_policy = Some(()),
            4 => t.session_control_recovery_policy = Some(()),
            5 => t.session_effect_policy = Some(()),
            _ => {}
        }
        let tenants = if i == 6 {
            vec![t, Settings::default()]
        } else {
            vec![t]
        };
        let s = GatewayState {
            tenants,
            aifm: (i == 7).then_some(()),
            ..Default::default()
        };
        let m = match i {
            0 => LocalCompose,
            6 | 7 => Enterprise,
            _ => Kubernetes,
        };
        assert_eq!(s.effective_deployment_mode(), m);
        assert_eq!(s.kubernetes_enabled(), m == Kubernetes);
        assert_eq!(catalog::frame(&s)["deployment_mode"], m.as_str());
        let other = s.with_deployment_mode(Enterprise);
        assert_eq!(other.effective_deployment_mode(), Enterprise);
    }
    let explicit = GatewayState::default().with_deployment_mode(Kubernetes);
    assert!(explicit.kubernetes_enabled());
    assert_eq!(explicit.effective_deployment_mode(), Kubernetes);
    for mode in [LocalCompose, Enterprise, Kubernetes] {
        let s = GatewayState::default().with_deployment_mode(mode);
        assert_eq!(DeploymentMode::from_str_checked(mode.as_str()), Some(mode));
        assert!(typescript(&catalog::frame(&s)));
    }
    assert_eq!(DeploymentMode::from_str_checked("other"), None);
}
#[test]
fn release_priority_and_revision_abbreviation_preserve_exact_versions() {
    for (runtime, build, expected) in [
        (Some("v27.01.01.2"), Some("1.2.3"), "27.01.01.2"),
        (
            Some("1.2.3-alpha.1+abc.43"),
            Some("bad"),
            "1.2.3-alpha.1+abc.43",
        ),
        (None, Some("v1.2.3"), "1.2.3"),
        (Some("bad"), Some("4.5.6"), "4.5.6"),
        (Some(""), None, "26.12.29"),
        (None, None, "26.12.29"),
    ] {
        let p =
            resolve_product_version_from(runtime, build, "26.12.29", Some("ABCDEF012345FFFFFFFF"));
        assert_eq!(p.version, expected);
        assert_eq!(p.release, format!("v{expected}"));
        assert_eq!(p.revision, "abcdef012345");
        assert_eq!(p.product, "ai-guard");
    }
    for n in [11, 12, 40, 64, 65] {
        let p = resolve_product_version_from(None, None, "1.2.3", Some(&"F".repeat(n)));
        assert_eq!(
            p.revision,
            if (12..=64).contains(&n) {
                "ffffffffffff"
            } else {
                "unknown"
            }
        );
    }
    assert_eq!(
        resolve_product_version_from(None, None, "1.2.3", Some("abcdefghijkl")).revision,
        "unknown"
    );
}
#[test]
fn invalid_calendar_dates_numeric_identifiers_and_malformed_releases_are_skipped() {
    for valid in [
        "00.02.29.0",
        "24.02.29.1-rc.2",
        "26.04.30.0",
        "26.03.31.0",
        "1.2.3",
        "1.2.3-rc.0+build.03",
    ] {
        assert_eq!(
            resolve_product_version_from(Some(valid), None, "4.5.6", None).version,
            valid
        );
    }
    for bad in [
        "",
        "v",
        "é1.2.3",
        "1.2",
        "01.2.3",
        "1.02.3",
        "1.2.03",
        "1.2.3+",
        "1.2.3-",
        "1.2.3-01",
        "1.2.3+test..1",
        "1.2.3-a!",
        "27.02.29.0",
        "26.04.31.2",
        "25.13.01.1",
        "25.00.01.1",
        "25.11.00.1",
        "26.1.01.0",
        "26.01.1.0",
        "x6.02.03.4",
        "26.z2.03.4",
        "26.02.x3.4",
        "26.02.03.04",
        "26.02.03.04+meta",
    ] {
        assert_eq!(
            resolve_product_version_from(Some(bad), None, "4.5.6", None).version,
            "4.5.6",
            "{bad}"
        );
    }
}
#[test]
fn rd010_resolver_should_accept_its_own_release_name_at_the_length_boundary() {
    for n in [63, 64] {
        let raw = format!("1.2.3+{}", "b".repeat(n - 6));
        let first = resolve_product_version_from(Some(&raw), None, "4.5.6", None);
        assert_eq!(first.version, raw);
        let next = resolve_product_version_from(Some(&first.release), None, "4.5.6", None);
        assert_eq!(
            next.version,
            first.version,
            "{n}-byte version produces a {}-byte release name",
            first.release.len()
        );
    }
}
fn status() -> Value {
    json!({"schema_version":1,"product":"ai-guard","version":"26.12.29","release":"v26.12.29","component":"gateway","build":{"id":"b_1","revision":"a".repeat(40)},"deployment_mode":"enterprise"})
}
#[test]
fn all_product_components_keep_date_mode_and_identity_through_the_wire() {
    use Component::*;
    for component in [
        Gateway,
        Dashboard,
        Agentsandbox,
        Provider,
        Diagnose,
        DemoPki,
        Relay,
        AuditCheckpoint,
        Activity,
    ] {
        let v = BuildStatusV1::current(component).with_deployment_mode(DeploymentMode::Kubernetes);
        let bytes = serde_json::to_vec(&v).unwrap();
        let restored = BuildStatusV1::from_json(&bytes, component).unwrap();
        assert_eq!(v, restored);
        assert_eq!(v.version(), env!("CARGO_PKG_VERSION"));
        assert_eq!(
            v.release(),
            Some(format!("v{}", env!("CARGO_PKG_VERSION")).as_str())
        );
        assert_eq!(v.deployment_mode(), Some(DeploymentMode::Kubernetes));
        assert_eq!(serde_json::to_value(component).unwrap(), component.as_str());
    }
}
#[test]
fn build_status_rejects_bad_envelopes_and_preserves_a_valid_different_version() {
    let parse =
        |v: &Value| BuildStatusV1::from_json(&serde_json::to_vec(v).unwrap(), Component::Gateway);
    let base = status();
    let s = parse(&base).unwrap();
    assert_eq!(serde_json::to_value(s).unwrap(), base);
    assert!(BuildStatusV1::from_json(b"", Component::Gateway).is_err());
    assert!(BuildStatusV1::from_json(&vec![b' '; 8193], Component::Gateway).is_err());
    for bad in [json!([]), json!(false), json!({"build":[]})] {
        assert!(parse(&bad).is_err());
    }
    for (p, value) in [
        ("/schema_version", json!(2)),
        ("/product", json!("other")),
        ("/version", json!("x")),
        ("/release", json!(null)),
        ("/release", json!("1")),
        ("/release", json!("v1.2.3")),
        ("/deployment_mode", json!(false)),
        ("/component", json!({})),
        ("/component", json!("dashboard")),
        ("/build", json!([])),
        ("/build/id", json!("")),
        ("/build/id", json!("b".repeat(65))),
        ("/build/id", json!("in valid")),
        ("/build/revision", json!("a".repeat(39))),
        ("/build/revision", json!("z".repeat(40))),
    ] {
        let mut v = base.clone();
        *v.pointer_mut(p).unwrap() = value;
        assert!(parse(&v).is_err(), "{p}");
    }
    let mut v = base.clone();
    v["build"] = json!({"id":null,"revision":null});
    v.as_object_mut().unwrap().remove("release");
    v.as_object_mut().unwrap().remove("deployment_mode");
    assert!(parse(&v).is_ok());
    v["build"] = json!({"id":"a".repeat(64),"revision":"b".repeat(64)});
    assert!(parse(&v).is_ok());
    v["build"] = json!({"id":null});
    assert!(parse(&v).is_err());
    let mut exact = serde_json::to_vec(&base).unwrap();
    exact.resize(8192, b' ');
    assert!(BuildStatusV1::from_json(&exact, Component::Gateway).is_ok());
}
#[test]
fn cli_version_end_of_options_help_and_json_have_distinct_results() {
    let cmd =
        |c, input: &[&str]| early_output(c, &input.iter().map(OsString::from).collect::<Vec<_>>());
    for flag in ["--version", "-V"] {
        let text = cmd(Component::Dashboard, &[flag]).unwrap().unwrap();
        assert!(text.starts_with("dashboard "));
        assert!(text.ends_with("revision: unknown\n"));
    }
    for args in [
        vec!["--version=one"],
        vec!["-Vv"],
        vec!["version", "other"],
        vec!["launch", "-V"],
    ] {
        assert!(cmd(Component::Agentsandbox, &args).unwrap().is_err());
    }
    for args in [
        vec![],
        vec!["version", "--help"],
        vec!["version", "-h"],
        vec!["run", "--", "--version"],
        vec!["other"],
    ] {
        assert!(cmd(Component::Agentsandbox, &args).is_none());
    }
    assert!(cmd(Component::Gateway, &["version"]).is_none());
    let raw = cmd(Component::Agentsandbox, &["version", "--json"])
        .unwrap()
        .unwrap();
    let got = BuildStatusV1::from_json(raw.as_bytes(), Component::Agentsandbox).unwrap();
    assert_eq!(got.version(), env!("CARGO_PKG_VERSION"));
    assert_eq!(
        cmd(Component::Agentsandbox, &["version"]).unwrap(),
        cmd(Component::Agentsandbox, &["-V"]).unwrap()
    );
}
#[test]
fn build_id_is_checked_over_the_whole_string_and_empty_arguments_are_unset() {
    let pkg = env!("CARGO_PKG_VERSION");
    for candidate in [None, Some(""), Some(pkg)] {
        assert!(build_identity::compiler_pair(candidate, pkg));
    }
    for candidate in ["26.12.2", "26.12.2x", " 26.12.29", "26.12.29-rc.1"] {
        assert!(!build_identity::compiler_pair(Some(candidate), pkg));
    }
}
#[test]
fn calendar_and_semver_parsers_refuse_foreign_digits_and_empty_fields() {
    for invalid in [
        "",
        "1.2.3+build",
        "２６.１２.２９.０",
        "2.12.29.0",
        "26.12.29.",
        "26.12.29.1-01",
        "27.02.29.0",
        "26.12.29.x",
    ] {
        assert!(!build_identity::calendar(invalid), "{invalid}");
    }
    assert!(!build_identity::calendar(&"1".repeat(65)));
    for invalid in [
        "",
        "1.2.",
        "1..3",
        "x.1.3",
        "é.1.3",
        "2.3.a",
        "1.2.3-alpha.01",
        "1.2.3+..1",
    ] {
        assert!(!build_identity::accepted(invalid), "{invalid}");
    }
    assert!(!build_identity::accepted(&"1".repeat(65)));
}
#[test]
fn raw_config_catalog_handles_blank_overlong_and_duplicate_values() {
    let list = vec![
        String::new(),
        "x".repeat(257),
        "  worker:2027  ".into(),
        "worker:2027".into(),
    ];
    let state = GatewayState {
        configured_worker_images: Arc::new(list),
        ..Default::default()
    };
    let frame = catalog::frame(&state);
    let images = frame["catalog"]["worker_images"].as_array().unwrap();
    assert_eq!(images.len(), 3);
    assert_eq!(images[0]["image"], "worker:2027");
    assert_eq!(images[1]["source"], "default");
    assert!(typescript(&frame));
}
'''

if __name__ == '__main__':
    sys.exit(main())
