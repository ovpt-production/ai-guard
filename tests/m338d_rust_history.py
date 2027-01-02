"""Offline branch tests against the checked-out AI-Guard Rust code: history.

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
DEPS_NEEDED = ['anyhow', 'axum', 'chrono', 'rusqlite', 'serde', 'serde_json', 'serde_urlencoded', 'tempfile', 'uuid']
SPANS = {'src/model.rs': [(1, 2), (19, 61), (106, 195)],
 'src/identity/access.rs': [(6, 11), (128, 154), (182, 220), (321, 324)],
 'src/identity/types.rs': [(333, 351), (518, 541)],
 'src/identity/registry_search.rs': [(4, 55), (61, 77)],
 'src/guard_v1/wire.rs': [(942, 947)],
 'src/api/human.rs': [(1836, 2025), (3280, 3415)],
 'src/audit/human.rs': [(802, 808), (810, 862), (1037, 1048)],
 'src/audit/human/enterprise_governance.rs': [(24, 31), (62, 92)],
 'src/api/human/enterprise_governance.rs': [(43, 43),
                                            (49, 56),
                                            (333, 343),
                                            (540, 574),
                                            (1046, 1105),
                                            (1128, 1238),
                                            (1361, 1418),
                                            (1439, 1474)],
 'src/persistent_session/mod.rs': [(67, 67),
                                   (232, 253),
                                   (295, 337),
                                   (528, 546),
                                   (571, 599),
                                   (739, 761)],
 'src/persistent_session/pagination.rs': [(11, 285)],
 'src/persistent_session/store.rs': [(830, 869), (2002, 2112), (1274, 1291)],
 'src/api/human/persistent_sessions.rs': [(467, 539), (551, 562)]}
ADAPTERS = {'src/identity/types.rs': {352: '}'},
 'src/audit/human.rs': {801: 'fn '
                             'project(payload:String,kind:&str,resource_id:String,received_at:String,actor_display_name:Option<String>,filter:&Selection)->anyhow::Result<HumanEventItemV1>{',
                        863: 'Ok(item)}'},
 'src/api/human/enterprise_governance.rs': {1360: 'fn '
                                                  'merged_catalog(live:Option<ParsedModelsCatalog>,policy:EnterpriseWorkspacePolicyV1,read_receipt:HumanReadReceiptV1)->EnterpriseModelsResponseV1{let '
                                                  'xai_configured=false;let '
                                                  'xai_live:Option<ParsedModelsCatalog>=None;',
                                            1475: 'body}'},
 'src/persistent_session/store.rs': {829: 'impl SessionRows{',
                                     870: '}',
                                     1273: 'impl SessionRows{pub(super) fn '
                                           'set_history_reason(&self,session_id:Uuid,terminal_state:PersistentSessionStateV1,reason:&str,now_ms:i64)->Result<(),PersistentSessionError>{let '
                                           'tx=self.conn.lock().unwrap();',
                                     1292: 'Ok(())}}'},
 'src/api/human/persistent_sessions.rs': {550: 'fn '
                                               'options(query:PersistentSessionPageQuery)->ApiResult<(usize,usize,usize)>{',
                                          563: 'Ok((active_limit,history_limit,max_bytes))}'}}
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
    with tempfile.TemporaryDirectory(prefix="m338d-rust-history-") as dirname:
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
#![allow(dead_code, unused_imports, unused_variables, private_interfaces)]
use chrono::Utc;
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Mutex;
use uuid::Uuid;
mod model {
    include!("src/model.rs");
}
use model::{CommandSpec, Decision, Event, Outcome};
mod guard_v1 {
    pub mod wire {
        include!("src/guard_v1/wire.rs");
    }
}
mod registry {
    include!("src/identity/registry_search.rs");
}
use registry::{RegistrySearch, RegistryWindow};
include!("src/identity/access.rs");
include!("src/identity/types.rs");
fn key(i: u128) -> Uuid {
    Uuid::from_u128(i)
}
fn ident(i: u128) -> String {
    key(i).to_string()
}
type ApiResult<T> = Result<T, &'static str>;
fn invalid_request() -> &'static str {
    "invalid"
}
const NOW: &str = "2027-01-01T10:00:00Z";
const END: &str = "2027-01-01T10:00:01Z";
mod logs {
    use super::*;
    struct Selection {
        view: HumanReadViewV1,
    }
    include!("src/audit/human.rs");
    include!("src/api/human.rs");
    fn request(q: &str) -> PageQuery {
        serde_urlencoded::from_str(q).unwrap()
    }
    fn raw(n: u128) -> Event {
        let mut e = Event::new("activity.reported");
        e.id = ident(n);
        e.timestamp = NOW.to_owned();
        e.trace_id = Some(format!("trace-{n}"));
        e.source = "day.report".into();
        e.data = json!({"data_workspace_id":ident(n+1000),"data_workspace_slug":format!("batch-{n}"),"notes":"only-in-content"});
        e.decision = Some(Decision::new(Outcome::Allow, "demo", "done"));
        e
    }
    fn entry(e: Event, at: &str, res: &str, detail: bool) -> HumanEventItemV1 {
        let selector = Selection {
            view: if detail {
                HumanReadViewV1::Content
            } else {
                HumanReadViewV1::Metadata
            },
        };
        project(
            serde_json::to_string(&e).unwrap(),
            "session",
            res.into(),
            at.into(),
            Some("Sample".into()),
            &selector,
        )
        .unwrap()
    }
    fn selected(q: &str, mut rows: Vec<HumanEventItemV1>) -> Vec<String> {
        let params = request(q);
        let key = params.key(Traversal::Events).unwrap();
        apply_server_event_filters(&key, &mut rows);
        rows.into_iter().map(|r| r.metadata.id).collect()
    }
    #[test]
    fn matching_filters_are_anded_and_selected_ids_stay_in_input_order() {
        let mut none = raw(12);
        none.decision = None;
        let mut review = raw(13);
        review.decision = Some(Decision::new(Outcome::Review, "test", "later"));
        let mut deny = raw(14);
        deny.decision = Some(Decision::new(Outcome::Deny, "test", "no"));
        let rows = vec![
            entry(raw(11), NOW, "r11", false),
            entry(none, END, "r12", false),
            entry(review, END, "r13", true),
            entry(deny, "2027-01-01T11:00:01+01:00", "r14", false),
        ];
        for (q, ids) in [
            ("", vec![11, 12, 13, 14]),
            ("decision=allow", vec![11]),
            ("decision=none", vec![12]),
            ("decision=review", vec![13]),
            ("decision=deny", vec![14]),
            ("q=report&ws=BATCH-11", vec![11]),
            ("q=only-in-content", vec![13]),
            ("q=absent", vec![]),
            ("trace=only-in-content", vec![13]),
            ("trace=missing", vec![]),
            ("ws=unknown", vec![]),
            ("decision=review&ws=batch-11", vec![]),
            (
                "from_ts=2027-01-01T10:00:01Z&to_ts=2027-01-01T10:00:01Z",
                vec![12, 13, 14],
            ),
            ("to_ts=2027-01-01T10:00:00Z", vec![11]),
        ] {
            assert_eq!(
                selected(q, rows.clone()),
                ids.into_iter().map(ident).collect::<Vec<_>>(),
                "{q}"
            );
        }
        assert_eq!(
            selected(&format!("ws={}", ident(1011)), rows.clone()),
            [ident(11)]
        );
        assert_eq!(selected(&format!("trace={}", ident(14)), rows), [ident(14)]);
    }
    #[test]
    fn filters_reject_invalid_bounds_and_unsupported_combinations() {
        let empty = request("");
        assert!(!empty.has_event_detail_filters());
        assert_eq!(empty.key(Traversal::Events).unwrap().limit, 25);
        for q in [
            "cursor=anchor",
            "resource_id=ref",
            "resource_kind=session",
            "data_workspace_id=ref",
            "q=name",
            "decision=review",
            "from_ts=2027-01-01T10:00:00Z",
            "to_ts=2027-01-01T10:00:00Z",
            "trace=sample",
            "ws=sample",
        ] {
            assert!(request(q).has_event_detail_filters(), "{q}");
        }
        for q in [
            "limit=0",
            "limit=101",
            "resource_kind=project",
            "resource_id=only",
            "resource_id=&resource_kind=session",
            "from_ts=none",
            "to_ts=none",
            "decision=oops",
        ] {
            assert!(request(q).key(Traversal::Events).is_err(), "{q}");
        }
        for name in ["from_ts", "to_ts", "q", "ws", "trace", "decision"] {
            assert!(
                request(&format!("{name}={}", "a".repeat(129)))
                    .key(Traversal::Export)
                    .is_err()
            );
        }
        for q in ["view=metadata", "resource_kind=session&resource_id=row"] {
            assert!(request(q).key(Traversal::Resources).is_err());
        }
        for q in ["q=search", "ws=sample", "trace=sample", "decision=none"] {
            assert!(request(q).key(Traversal::Stream).is_err());
        }
        let q = request("resource_kind=session&resource_id=row&view=metadata&limit=100");
        let key = q.key(Traversal::Stream).unwrap();
        assert_eq!(key.limit, 100);
        assert_eq!(key.resource.unwrap().resource_id, "row");
        assert_eq!(
            request("q=+++").key(Traversal::Events).unwrap().search_q,
            None
        );
        let parsed = request("q=+r%C3%A9sum%C3%A9+&view=content&decision=review")
            .key(Traversal::Export)
            .unwrap();
        assert_eq!(parsed.search_q.as_deref(), Some("résumé"));
        assert_eq!(parsed.view, HumanReadViewV1::Content);
    }
    #[test]
    fn workspace_id_parses_the_same_on_the_specialized_and_paged_routes() {
        for (query, ok) in [
            ("", true),
            ("?data_workspace_id=invalid", false),
            (
                "?data_workspace_id=00000000-0000-0000-0000-000000000000",
                false,
            ),
            (
                "?data_workspace_id=12345678-1000-4000-8000-000000000001",
                true,
            ),
        ] {
            let uri = format!("/list{query}").parse().unwrap();
            let a = parse_optional_data_workspace_query(&uri);
            let b = request(query.trim_start_matches('?')).parsed_data_workspace_id();
            assert_eq!(a, b);
            assert_eq!(a.is_ok(), ok);
        }
        for url in ["/list?", "/list?other=test", "/list?data_workspace_id="] {
            assert!(parse_optional_data_workspace_query(&url.parse().unwrap()).is_err());
        }
    }
    #[test]
    fn registry_search_handles_utf8_boundaries_with_one_folded_query() {
        for (raw, ok) in [
            ("a", true),
            (" ", false),
            ("item ", false),
            (" item", false),
            ("", false),
            ("bad!", false),
            ("x@y._- 42", true),
        ] {
            assert_eq!(RegistrySearch::try_from(raw.to_string()).is_ok(), ok);
        }
        assert!(RegistrySearch::try_from("é".repeat(64)).is_ok());
        assert!(RegistrySearch::try_from("é".repeat(65)).is_err());
        let query = RegistrySearch::try_from("ÉQUIPE".to_owned()).unwrap();
        let window = RegistryWindow {
            limit: 5,
            search: Some(&query),
        };
        assert_eq!(window.scan_limit(), 256);
        assert!(window.matches(&["autre", "équipe-A"]));
        assert!(!window.matches(&["equipe"]));
        assert_eq!(RegistryWindow::from(5).scan_limit(), 5);
        assert!(RegistryWindow::from(5).matches(&[]));
    }
    #[test]
    fn rd016_trace_filter_must_find_the_trace_id_shown_in_the_search_hint() {
        let event = raw(42);
        assert_eq!(event.trace_id.as_deref(), Some("trace-42"));
        let metadata = entry(event, NOW, "session-1", false);
        assert_eq!(
            selected(&format!("trace={}", ident(42)), vec![metadata.clone()]),
            [ident(42)]
        );
        assert_eq!(
            selected("trace=trace-42", vec![metadata]),
            [ident(42)],
            "the event ID is searchable but the top level trace ID is absent from the projected record"
        );
    }
    #[test]
    fn rd017_workspace_filter_must_not_match_an_unrelated_session_name() {
        let mut owned = raw(11);
        owned.data["data_workspace_slug"] = json!("acde");
        let exact = entry(owned, NOW, &ident(1), false);
        let other = entry(raw(12), NOW, "aeddacde-3f47-4f69-be51-69e201ae9e33", false);
        assert_eq!(
            other.metadata.data_workspace_slug.as_deref(),
            Some("batch-12")
        );
        assert_eq!(
            selected("ws=acde", vec![exact, other]),
            [ident(11)],
            "session label matched instead of workspace slug or ID"
        );
    }
    #[test]
    fn rd018_inverted_journal_period_must_not_be_accepted_as_zero_results() {
        let q = request("from_ts=2027-01-02T00:00:00Z&to_ts=2027-01-01T23:59:59Z");
        if let Ok(key) = q.key(Traversal::Events) {
            let mut rows = vec![entry(raw(1), NOW, "a", false)];
            apply_server_event_filters(&key, &mut rows);
            panic!(
                "inverted window accepted, {} rows left and export accepted={}",
                rows.len(),
                q.key(Traversal::Export).is_ok()
            );
        }
    }
    #[test]
    fn metadata_envelope_accepts_normalized_sources_and_rejects_empty_resource_names() {
        let mut e = raw(88);
        e.source = "day.report_v2-3".into();
        e.validate().unwrap();
        let row = entry(e.clone(), NOW, &"s".repeat(37), false);
        assert_eq!(row.metadata.source, "day.report_v2-3");
        assert_eq!(
            row.metadata.resource_display_name.as_deref(),
            Some(format!("Session {}", "s".repeat(32)).as_str())
        );
        for source in ["a name", "", "other-source-name-v1.34.5678901234567890"] {
            e.source = source.into();
            assert_eq!(
                entry(e.clone(), NOW, "report", false).metadata.source,
                "unknown"
            );
        }
        assert!(
            request("resource_kind=session&resource_id=row&q=one")
                .key(Traversal::Resources)
                .is_err()
        );
        assert!(request("limit=1").key(Traversal::Resources).is_ok());
        assert!(
            request("resource_kind=session&resource_id=++")
                .key(Traversal::Events)
                .is_err()
        );
        assert!(
            request(&format!(
                "resource_kind=session&resource_id={}",
                "s".repeat(257)
            ))
            .key(Traversal::Events)
            .is_err()
        );
        assert!(request("q=one%0Atwo").key(Traversal::Events).is_err());
        assert!(RegistrySearch::try_from("g".repeat(257)).is_err());
    }
}
mod discovery {
    use super::*;
    include!("src/audit/human/enterprise_governance.rs");
    include!("src/api/human/enterprise_governance.rs");
    fn reply(v: Value) -> EnterpriseModelsResponseV1 {
        let parsed = parse_discovered_models_payload(&v);
        let active = (!parsed.entries.is_empty()).then_some(parsed);
        merged_catalog(
            active,
            EnterpriseWorkspacePolicyV1::default(),
            HumanReadReceiptV1 {
                request_id: ident(1),
                audit_event_id: ident(2),
                received_at: NOW.into(),
            },
        )
    }
    #[test]
    fn live_catalog_replaces_matching_builtin_and_keeps_model_provenance() {
        let fallback = reply(json!({"models":[]}));
        assert_eq!(fallback.source, "sovereign_catalog_fallback");
        assert_eq!(fallback.models.len(), 1);
        assert!(!fallback.mixed_with_builtin);
        assert_eq!(fallback.models[0].model_source, Some("builtin_sovereign"));
        assert!(fallback.models[0].is_default);
        let models = reply(
            json!({"data":[{"id":"claude-haiku-5-5","name":"Haiku","owned_by":"Claude","capabilities":["text","tools"],"context_window":1024,"status":"preview"},{"id":"gpt-6-luna","display_name":"Luna","provider":"GPT"},{"id":"gemini-3.5-flash-lite","status":"deprecated"}]}),
        );
        assert!(models.mixed_with_builtin);
        assert_eq!(models.total_discovered, 3);
        assert_eq!(models.models.len(), 4);
        assert_eq!(models.models[0].id, DEFAULT_ENTERPRISE_MODEL_ID);
        assert_eq!(models.models[1].id, "claude-haiku-5-5");
        assert_eq!(models.models[1].provider, "Claude");
        assert_eq!(models.models[1].display_name, "Haiku");
        assert!(models.models[1].context_window_declared && models.models[1].capabilities_declared);
        assert_eq!(models.models[1].status, "preview");
        assert_eq!(models.models[2].status, "deprecated");
        assert_eq!(models.models[3].display_name, "Luna");
        assert!(
            !models.models[3].context_window_declared && !models.models[3].capabilities_declared
        );
        let replaced =
            reply(json!({"models":[{"id":"astra-6.3","provider":"demo","context_window":4096}]}));
        assert!(!replaced.mixed_with_builtin);
        assert_eq!(replaced.models.len(), 1);
        assert_eq!(replaced.models[0].provider, "demo");
        assert_eq!(replaced.models[0].context_window, 4096);
        assert_eq!(replaced.models[0].model_source, Some("live_discovered"));
    }
    #[test]
    fn model_shape_and_limits_keep_declared_values_separate_from_fallbacks() {
        for input in [
            json!({}),
            json!([]),
            json!({"models":null}),
            json!({"data":[{},{"id":""},{"id":"unusable id"},{"id":"x".repeat(129)}]}),
        ] {
            assert_eq!(parse_discovered_models_payload(&input).entries.len(), 0);
        }
        let catalog = parse_discovered_models_payload(
            &json!({"models":[{"id":"model/name:1","display_name":"   ","provider":"  ","context_window":1023,"capabilities":["",7,"a".repeat(33),"é"," code "]},{"id":"a.b_2","display_name":"a".repeat(129),"provider":"b".repeat(129),"capabilities":[],"context_window":4294967296_u64}]}),
        );
        assert_eq!(catalog.entries.len(), 2);
        let a = &catalog.entries[0];
        assert_eq!(a.capabilities, ["code"]);
        assert_eq!(a.display_name, "model/name:1");
        assert!(!a.context_window_declared);
        let b = &catalog.entries[1];
        assert_eq!(b.display_name, "a.b_2");
        assert!(!b.capabilities_declared);
        assert!(!b.context_window_declared);
        let ids = (0..128)
            .map(|i| json!({"id":format!("item-{i}")}))
            .collect::<Vec<_>>();
        let exact = reply(json!({"data":ids}));
        assert!(!exact.truncated);
        assert_eq!(exact.total_discovered, 128);
        assert_eq!(exact.models.len(), 129);
    }
    #[test]
    fn rd019_case_variant_of_the_builtin_name_must_not_create_two_default_models() {
        let result = reply(json!({"data":[{"id":"ASTRA-6.3","name":"Live label"}]}));
        let selected = result
            .models
            .iter()
            .filter(|m| m.is_default)
            .map(|m| m.id.clone())
            .collect::<Vec<_>>();
        assert_eq!(
            selected.len(),
            1,
            "{} default labels: {:?}",
            selected.len(),
            selected
        );
    }
    #[test]
    fn rd020_repeated_model_records_must_not_consume_the_entire_discovery_budget() {
        let mut entries = vec![json!({"id":"gpt-6-luna"}); 128];
        entries.push(json!({"id":"gemini-3.5-flash-lite"}));
        let r = reply(json!({"models":entries}));
        let shown = r.models.iter().map(|x| x.id.as_str()).collect::<Vec<_>>();
        assert!(
            shown.contains(&"gemini-3.5-flash-lite"),
            "129 rows, two live IDs, shown={shown:?}, reported_discovered={}, truncated={}",
            r.total_discovered,
            r.truncated
        );
    }
    #[test]
    fn rd021_an_explicitly_inactive_model_must_not_be_advertised_as_active() {
        let result = reply(json!({"models":[{"id":"llm-paused","status":"inactive"}]}));
        for model in result.models {
            if model.id == "llm-paused" {
                assert_ne!(
                    model.status, "active",
                    "input status inactive turned into active"
                );
            }
        }
    }
}
mod sessions {
    use super::*;
    include!("src/persistent_session/mod.rs");
    mod pagination {
        include!("src/persistent_session/pagination.rs");
    }
    use pagination::*;
    struct SessionRows {
        tenant_id: String,
        conn: Mutex<Connection>,
    }
    mod data {
        use super::*;
        include!("src/persistent_session/store.rs");
        impl SessionRows {
            pub(super) fn query(
                &self,
                req: &PersistentSessionPageRequestV2,
            ) -> Result<PersistentSessionPagesSnapshotV2, PersistentSessionError> {
                req.validate()?;
                self.list_sessions_page(req)
            }
        }
    }
    mod human_state {
        pub const CURSOR_HEX_BYTES: usize = crate::HUMAN_CURSOR_HEX_BYTES;
        pub enum StateFailure {
            InvalidCursor,
        }
    }
    fn state_failure(_: human_state::StateFailure) -> &'static str {
        "invalid"
    }
    fn invalid_persistent_session_request() -> &'static str {
        "invalid"
    }
    include!("src/api/human/persistent_sessions.rs");
    fn sample(n: u128, state: PersistentSessionStateV1) -> PersistentSessionRecordV1 {
        PersistentSessionRecordV1 {
            schema_version: PERSISTENT_SESSION_SCHEMA_V1.into(),
            session_id: key(n),
            tenant_id: "demo".into(),
            owner_principal_id: "sample".into(),
            mission_id: Some(key(1000 + n)),
            image_ref: "local:example".into(),
            container_name: format!("workspace-{n}"),
            workspace_volume: format!("volume-{n}"),
            state,
            hardening: Default::default(),
            egress: Default::default(),
            created_at_ms: 1000,
            last_activity_at_ms: 1200,
            expires_at_ms: 9000,
            idle_timeout_secs: 600,
            exec_count: n as u64,
            checkpoint_count: 1,
            termination_reason: (!state.is_active()).then(|| "terminée".into()),
            terminated_at_ms: (!state.is_active()).then_some(3000),
        }
    }
    fn new_rows() -> SessionRows {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE persistent_sessions(session_id TEXT PRIMARY KEY, tenant_id TEXT,owner_principal_id TEXT,mission_id TEXT,image_ref TEXT, container_name TEXT,workspace_volume TEXT,state TEXT,hardening_json TEXT,egress_json TEXT,created_at_ms INTEGER,last_activity_at_ms INTEGER,expires_at_ms INTEGER,idle_timeout_secs INTEGER,exec_count INTEGER,checkpoint_count INTEGER,termination_reason TEXT,terminated_at_ms INTEGER)").unwrap();
        SessionRows {
            tenant_id: "demo".into(),
            conn: Mutex::new(conn),
        }
    }
    fn insert(db: &SessionRows, row: &PersistentSessionRecordV1) {
        db.conn.lock().unwrap().execute("INSERT INTO persistent_sessions VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)",params![row.session_id.to_string(),row.tenant_id,row.owner_principal_id,row.mission_id.map(|x|x.to_string()),row.image_ref,row.container_name,row.workspace_volume,row.state.as_str(),serde_json::to_string(&row.hardening).unwrap(),serde_json::to_string(&row.egress).unwrap(),row.created_at_ms,row.last_activity_at_ms,row.expires_at_ms,row.idle_timeout_secs as i64,row.exec_count as i64,row.checkpoint_count as i64,row.termination_reason,row.terminated_at_ms]).unwrap();
    }
    fn query(a: usize, h: usize) -> PersistentSessionPageRequestV2 {
        PersistentSessionPageRequestV2 {
            active_limit: a,
            history_limit: h,
            active_after: None,
            history_after: None,
            owner_filter: None,
        }
    }
    fn item_ids(slice: &PersistentSessionSegmentSliceV2) -> Vec<u128> {
        slice
            .items
            .iter()
            .map(|item| item.session_id.as_u128())
            .collect()
    }
    fn samples(a: usize, h: usize) -> PersistentSessionPagesSnapshotV2 {
        use PersistentSessionStateV1::*;
        PersistentSessionPagesSnapshotV2 {
            active: PersistentSessionSegmentSliceV2 {
                items: (1..=a).rev().map(|i| sample(i as u128, Running)).collect(),
                has_more: false,
            },
            history: PersistentSessionSegmentSliceV2 {
                items: (1..=h)
                    .rev()
                    .map(|i| sample(100 + i as u128, Stopped))
                    .collect(),
                has_more: false,
            },
        }
    }
    fn decode(bytes: &[u8]) -> Value {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let js = r#"import {readFileSync} from "node:fs";import {parsePersistentSessionPage} from "./front/src/persistent-sessions-model.ts";const v=JSON.parse(readFileSync(0,'utf8'));try{process.stdout.write(JSON.stringify(parsePersistentSessionPage(v)));}catch(e){if(e.constructor.name!=="HumanContractError")throw e;process.stdout.write("null");}"#;
        let mut child = Command::new("node")
            .current_dir(env!("M338_SOURCE_ROOT"))
            .args([
                "--disable-warning=ExperimentalWarning",
                "--experimental-strip-types",
                "--input-type=module",
                "-e",
                js,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(bytes).unwrap();
        let reply = child.wait_with_output().unwrap();
        assert!(reply.status.success());
        serde_json::from_slice(&reply.stdout).unwrap()
    }
    #[test]
    fn parsed_size_defaults_and_dual_history_limits_are_consistent() {
        for (raw, expected) in [
            (None, (50, 50, 262144)),
            (Some(""), (50, 50, 262144)),
            (
                Some("active_limit=0&history_limit=1&max_bytes=4096"),
                (0, 1, 4096),
            ),
            (
                Some("active_limit=200&history_limit=0&max_bytes=262144"),
                (200, 0, 262144),
            ),
        ] {
            let result = options(parse_persistent_session_page_query(raw).unwrap()).unwrap();
            assert_eq!(result, expected);
            query(result.0, result.1).validate().unwrap();
        }
        for raw in [
            "active_limit=0&history_limit=0",
            "active_limit=1&active_limit=2",
            "active_limit=201",
            "history_limit=201",
            "active_limit=x",
            "history_limit=-1",
            "max_bytes=4095",
            "max_bytes=262145",
            "max_bytes=x",
            "none=1",
        ] {
            assert!(
                parse_persistent_session_page_query(Some(raw))
                    .and_then(options)
                    .is_err(),
                "{raw}"
            );
        }
        for (a, h) in [(0, 0), (201, 1), (1, 201)] {
            assert!(query(a, h).validate().is_err());
        }
    }
    #[test]
    fn sqlite_splits_current_and_past_rows_and_breaks_timestamp_ties_by_identifier() {
        use PersistentSessionStateV1::*;
        let db = new_rows();
        for (i, state) in [
            (2, Running),
            (3, Detached),
            (4, Stopped),
            (5, Expired),
            (6, Stopped),
            (7, Running),
        ] {
            let row = sample(i, state);
            assert_eq!(
                PersistentSessionStateV1::parse(state.as_str()).unwrap(),
                state
            );
            insert(&db, &row);
        }
        let mut q = query(2, 2);
        let page = db.query(&q).unwrap();
        assert_eq!(item_ids(&page.active), [7, 3]);
        assert_eq!(item_ids(&page.history), [6, 5]);
        assert!(page.active.has_more && page.history.has_more);
        q.active_after = page
            .active
            .items
            .last()
            .map(PersistentSessionPageKeyV2::from_record);
        q.history_after = page
            .history
            .items
            .last()
            .map(PersistentSessionPageKeyV2::from_record);
        insert(
            &db,
            &PersistentSessionRecordV1 {
                created_at_ms: 2000,
                ..sample(20, Running)
            },
        );
        let second = db.query(&q).unwrap();
        assert_eq!(item_ids(&second.active), [2]);
        assert_eq!(item_ids(&second.history), [4]);
        assert!(!second.active.has_more && !second.history.has_more);
        let only = db.query(&query(0, 200)).unwrap();
        assert_eq!(item_ids(&only.history), [6, 5, 4]);
        assert!(only.active.items.is_empty());
        assert!(!only.active.has_more);
        let live = db.query(&query(200, 0)).unwrap();
        assert!(live.history.items.is_empty());
        assert_eq!(item_ids(&live.active), [20, 7, 3, 2]);
        assert!(PersistentSessionStateV1::parse("other").is_err());
    }
    #[test]
    fn exact_utf8_envelope_roundtrips_with_latin_and_non_bmp_history() {
        for (a, h, cap) in [
            (0, 0, 4096),
            (1, 1, 4096),
            (6, 0, 4096),
            (0, 8, 4096),
            (16, 16, 8192),
            (200, 0, 262144),
        ] {
            let mut snapshot = samples(a, h);
            for r in &mut snapshot.history.items {
                r.termination_reason = Some("arrêt 📚 ".repeat(4));
            }
            let (out, wire) = pack_persistent_session_page_v2(
                snapshot.clone(),
                cap,
                8,
                |_, _| Ok("sample-a".into()),
                |_, _| Ok("sample-h".into()),
            )
            .unwrap();
            assert!(wire.len() <= cap);
            assert_eq!(
                serde_json::from_slice::<HttpPersistentSessionPageResponseV2>(&wire).unwrap(),
                out
            );
            assert_eq!(decode(&wire), serde_json::to_value(&out).unwrap());
            for (segment, initial) in [
                (&out.active, &snapshot.active),
                (&out.history, &snapshot.history),
            ] {
                assert_eq!(segment.has_more, segment.next_cursor.is_some());
                assert_eq!(segment.has_more, segment.items.len() < initial.items.len());
                assert_eq!(segment.items, initial.items[..segment.items.len()]);
                assert_eq!(segment.items.is_empty(), initial.items.is_empty());
            }
        }
    }
    #[test]
    fn size_shrink_and_minimum_progress_apply_to_both_segments() {
        for cap in [4095, 262145] {
            assert!(
                pack_persistent_session_page_v2(
                    samples(0, 0),
                    cap,
                    0,
                    |_, _| Ok(String::new()),
                    |_, _| Ok(String::new())
                )
                .is_err()
            );
        }
        let mut giant = samples(1, 1);
        giant.history.items[0].termination_reason = Some("📚".repeat(1024));
        assert!(
            pack_persistent_session_page_v2(
                giant,
                4096,
                0,
                |_, _| Ok(String::new()),
                |_, _| Ok(String::new())
            )
            .is_err()
        );
        for (a, h) in [(1, 3), (3, 1), (1, 1)] {
            let mut snapshot = samples(a, h);
            snapshot.active.has_more = true;
            snapshot.history.has_more = true;
            let actual = if a + h == 2 { 3000 } else { 1000 };
            let packed = pack_persistent_session_page_v2(
                snapshot,
                4096,
                8,
                |_, _| Ok("a".repeat(actual)),
                |_, _| Ok("h".repeat(actual)),
            );
            if a + h == 2 {
                assert!(packed.is_err());
                continue;
            }
            let (response, wire) = packed.unwrap();
            assert!(wire.len() <= 4096);
            assert!(!response.active.items.is_empty() && !response.history.items.is_empty());
            assert!(response.active.items.len() + response.history.items.len() < a + h);
            assert!(response.active.has_more && response.history.has_more);
        }
    }
    #[test]
    fn malformed_store_snapshots_and_serialization_interruption_are_reported() {
        for a in [true, false] {
            let mut snapshot = samples(0, 0);
            if a {
                snapshot.active.has_more = true;
            } else {
                snapshot.history.has_more = true;
            }
            assert!(
                pack_persistent_session_page_v2(
                    snapshot,
                    4096,
                    12,
                    |_, _| Ok(String::new()),
                    |_, _| Ok(String::new())
                )
                .is_err()
            );
        }
        let mut page = samples(1, 1);
        page.history.has_more = true;
        assert!(
            pack_persistent_session_page_v2(
                page,
                4096,
                8,
                |_, _| Ok("sample-a".into()),
                |_, _| Err(PersistentSessionError::Store("not available".into()))
            )
            .is_err()
        );
    }
    #[test]
    fn rd022_one_multiline_reason_must_not_hide_the_whole_session_history() {
        use PersistentSessionStateV1::*;
        let db = new_rows();
        let r = sample(2, Running);
        insert(&db, &r);
        insert(&db, &sample(3, Expired));
        insert(&db, &sample(5, Detached));
        let response = |s: &SessionRows| {
            let snapshot = s.query(&query(10, 10)).unwrap();
            let (page, wire) = pack_persistent_session_page_v2(
                snapshot,
                8192,
                8,
                |_, _| Ok("sample-a".into()),
                |_, _| Ok("sample-h".into()),
            )
            .unwrap();
            (page, decode(&wire))
        };
        db.set_history_reason(key(2), Stopped, "pause demandée par équipe", 1900)
            .unwrap();
        let (before, before_parsed) = response(&db);
        assert_eq!(before_parsed, serde_json::to_value(before).unwrap());
        db.set_history_reason(key(2), Stopped, "pause demandée\npar équipe", 1900)
            .unwrap();
        let (after, after_parsed) = response(&db);
        assert_eq!(after.history.items.len(), 2);
        assert_eq!(after.active.items.len(), 1);
        assert_eq!(
            after.history.items[1].termination_reason.as_deref(),
            Some("pause demandée\npar équipe")
        );
        assert!(
            !after_parsed.is_null(),
            "one line break in a persisted reason invalidated a page with two history rows and one active record"
        );
    }
    #[test]
    fn transmitted_byte_count_is_exact_on_an_exhausted_segment() {
        let s = samples(3, 1);
        let (v, wire) = pack_persistent_session_page_v2(
            s,
            8192,
            8,
            |_, _| Ok("sample-a".into()),
            |_, _| Ok("sample-h".into()),
        )
        .unwrap();
        assert!(!v.active.has_more && !v.history.has_more);
        assert_eq!(wire.len(), serde_json::to_vec(&v).unwrap().len());
        let mut forced = samples(2, 2);
        forced.active.has_more = true;
        forced.history.has_more = true;
        let mut active = vec![];
        let mut history = vec![];
        let (actual, wire) = pack_persistent_session_page_v2(
            forced,
            8192,
            8,
            |p, n| {
                active.push((p, n));
                Ok("sample-a".into())
            },
            |p, n| {
                history.push((p, n));
                Ok("sample-h".into())
            },
        )
        .unwrap();
        assert_eq!(
            active,
            vec![(
                PersistentSessionPageKeyV2::from_record(actual.active.items.last().unwrap()),
                wire.len()
            )]
        );
        assert_eq!(
            history,
            vec![(
                PersistentSessionPageKeyV2::from_record(actual.history.items.last().unwrap()),
                wire.len()
            )]
        );
    }

    #[test]
    fn each_segment_accepts_a_full_sized_paging_label_independently() {
        // Opaque labels are length fixtures only, never provided to a session service.
        let marker = "a".repeat(HUMAN_CURSOR_HEX_BYTES);
        for field in ["active_cursor", "history_cursor"] {
            for n in [
                0,
                HUMAN_CURSOR_HEX_BYTES - 1,
                HUMAN_CURSOR_HEX_BYTES,
                HUMAN_CURSOR_HEX_BYTES + 1,
            ] {
                let param = format!("{field}={}", "a".repeat(n));
                let r = parse_persistent_session_page_query(Some(&param));
                assert_eq!(r.is_ok(), n == HUMAN_CURSOR_HEX_BYTES);
                if let Ok(q) = r {
                    assert_eq!(
                        q.active_cursor,
                        (field == "active_cursor").then(|| marker.clone())
                    );
                    assert_eq!(
                        q.history_cursor,
                        (field == "history_cursor").then(|| marker.clone())
                    );
                }
            }
        }
    }
}
'''

if __name__ == '__main__':
    sys.exit(main())
