"""Offline branch tests against the checked-out AI-Guard Rust code: modeles.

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
DEPS_NEEDED = ['agentsandbox', 'anyhow', 'axum', 'serde', 'serde_json', 'tokio']
SPANS = {'src/api/ai_assistant.rs': [(29, 39), (78, 140), (358, 386), (403, 410), (421, 454), (458, 562)],
 'src/api/human/policy_tools.rs': [(2762, 2762), (3038, 3040), (3097, 3098)],
 'src/jev.rs': [(20, 101), (123, 154), (259, 289)],
 'src/jev/local.rs': [(6, 10), (14, 21), (29, 104), (176, 241)],
 'src/jev/transport.rs': [(10, 10), (236, 238), (242, 300), (326, 351)],
 'src/json.rs': [(1, 82)]}
ADAPTERS = {'src/api/ai_assistant.rs': {402: 'impl Client { fn '
                                  'format(&self,sanitized_context:&Value)->Result<Vec<u8>,AiAssistantError>{',
                             411: 'Ok(raw_request)} async fn '
                                  'receive(&self,request:Request)->Result<AiAssistantProposal,AiAssistantError>{',
                             455: 'Self::parse_response(&bytes,&Redactor::new(vec![]))',
                             456: '}',
                             357: 'impl Client {',
                             387: '}'},
 'src/api/human/policy_tools.rs': {3037: 'fn displayed_hours(ai_proposal:AiAssistantProposal,mut '
                                         'candidate_ttl_hours:Option<u32>)->Option<u32>{',
                                   3099: 'final_recommended_ttl_hours}'},
 'src/jev/local.rs': {175: 'impl LocalResponse {'},
 'src/jev/transport.rs': {235: 'pub(super) async fn receive(mut '
                               'request:Request,timeout_override:Option<Duration>)->Result<Vec<u8>,BackendFailure>{'}}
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
                                              binary,"-instr-profile="+str(prof),*[str(work/k) for k in ranges]],cwd=work))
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-modeles-") as dirname:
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
// Simulated response chunks only. No HTTP client is constructed.
use agentsandbox::{model::Outcome, redaction::Redactor};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;
#[path = "src/json.rs"]
mod json;
include!("src/jev.rs");
struct Request {
    status: u16,
    declared: Option<u64>,
    parts: VecDeque<Vec<u8>>,
    seen: Arc<AtomicUsize>,
    problem: Option<&'static str>,
}
struct Response(Request);
struct Offline;
impl Request {
    fn bytes(v: Vec<u8>, width: usize) -> Self {
        Self {
            status: 200,
            declared: None,
            parts: v.chunks(width).map(<[u8]>::to_vec).collect(),
            seen: Arc::default(),
            problem: None,
        }
    }
    fn timeout(self, _delay: Duration) -> Self {
        self
    }
    async fn send(self) -> Result<Response, Offline> {
        if self.problem == Some("send") {
            return Err(Offline);
        }
        if self.problem == Some("before_headers") {
            std::future::pending::<()>().await;
        }
        Ok(Response(self))
    }
}
impl Response {
    fn status(&self) -> StatusCode {
        StatusCode::from_u16(self.0.status).unwrap()
    }
    fn content_length(&self) -> Option<u64> {
        self.0.declared
    }
    async fn chunk(&mut self) -> Result<Option<Vec<u8>>, Offline> {
        let n = self.0.seen.fetch_add(1, Ordering::SeqCst);
        if n >= 1 && self.0.problem == Some("disconnect") {
            return Err(Offline);
        }
        if n >= 1 && self.0.problem == Some("body_pending") {
            std::future::pending::<()>().await;
        }
        Ok(self.0.parts.pop_front())
    }
}
mod transport {
    use super::*;
    use std::io::Write;
    fn transport_failure(
        _: &Offline,
        phase: TransportPhase,
        http_status: Option<u16>,
    ) -> BackendFailure {
        BackendFailure {
            error: JevError::TransportUnavailable,
            diagnostic: Some(TransportDiagnostic {
                hop: DiagnosticHop::ConfiguredEndpoint,
                phase,
                kind: TransportKind::TransportError,
                http_status,
            }),
        }
    }
    include!("src/jev/transport.rs");
}
fn run<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(future)
}
struct Client {
    provider_kind: String,
    model: String,
    disable_thinking: bool,
    timeout: Duration,
}
fn client() -> Client {
    Client {
        provider_kind: "openai".into(),
        model: "gpt-6-luna".into(),
        disable_thinking: false,
        timeout: Duration::from_secs(2),
    }
}
mod assistant {
    use super::*;
    use agentsandbox::guard_v1::wire::check_no_sensitive_text;
    include!("src/api/ai_assistant.rs");
    include!("src/api/human/policy_tools.rs");
    fn message() -> Value {
        json!({"explanation_fr":"  La tâche a été interrompue.  ","explanation_en":"  The task was interrupted.  ","recommended_ttl_hours":4})
    }
    fn complete(msg: Value) -> Value {
        json!({"choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":msg.to_string()}}]})
    }
    fn parse(v: &Value) -> Result<AiAssistantProposal, AiAssistantError> {
        run(client().receive(Request::bytes(serde_json::to_vec(v).unwrap(), 5)))
    }
    #[test]
    fn split_french_and_english_explanations_round_trip_at_the_reply_byte_limit() {
        let v = complete(message());
        let base = serde_json::to_vec(&v).unwrap();
        for size in [base.len(), 32767, 32768, 32769] {
            let mut raw = base.clone();
            raw.resize(size, b' ');
            for known in [true, false] {
                let mut req = Request::bytes(raw.clone(), if known { 1 } else { 777 });
                let count = req.seen.clone();
                req.declared = known.then_some(size as u64);
                let got = run(client().receive(req));
                if size <= 32768 {
                    let row = got.unwrap();
                    assert_eq!(row.explanation_fr, "La tâche a été interrompue.");
                    assert_eq!(row.explanation_en, "The task was interrupted.");
                    assert_eq!(row.recommended_ttl_hours, Some(4));
                    assert!(row.proposed_destinations.is_empty());
                } else {
                    assert_eq!(got.unwrap_err(), AiAssistantError::InvalidResponse);
                    assert_eq!(count.load(Ordering::SeqCst) == 0, known);
                }
            }
        }
    }
    #[test]
    fn encoded_request_budget_counts_prompt_and_the_two_json_envelopes() {
        let c = client();
        let overhead = c.format(&json!({"note":""})).unwrap().len();
        let remaining = MAX_REQUEST_BYTES - overhead;
        for (n, valid) in [
            (remaining - 1, true),
            (remaining, true),
            (remaining + 1, false),
        ] {
            let data = json!({"note":"v".repeat(n)});
            let res = c.format(&data);
            if valid {
                let raw = res.unwrap();
                assert_eq!(raw.len(), n + overhead);
                let p: Value = serde_json::from_slice(&raw).unwrap();
                assert_eq!(p["model"], "gpt-6-luna");
                assert_eq!(p["max_completion_tokens"], 512);
                assert_eq!(
                    serde_json::from_str::<Value>(p["messages"][1]["content"].as_str().unwrap())
                        .unwrap(),
                    data
                );
            } else {
                assert_eq!(res.unwrap_err(), AiAssistantError::RequestTooLarge);
            }
        }
        assert_eq!(
            c.format(&json!({"note":"\n".repeat(remaining/2)}))
                .unwrap_err(),
            AiAssistantError::RequestTooLarge
        );
    }
    #[test]
    fn response_errors_are_distinct_from_an_invalid_json_contract() {
        for reason in ["send", "disconnect", "body_pending"] {
            let mut req = Request::bytes(b"abcd".to_vec(), 2);
            req.problem = Some(reason);
            let c = Client {
                timeout: Duration::from_millis(25),
                ..client()
            };
            assert_eq!(
                run(c.receive(req)).unwrap_err(),
                AiAssistantError::Unavailable
            );
        }
        for status in [409, 429, 500, 503] {
            let mut req = Request::bytes(b"invalid".to_vec(), 1);
            req.status = status;
            let observed = req.seen.clone();
            assert_eq!(
                run(client().receive(req)).unwrap_err(),
                AiAssistantError::Unavailable
            );
            assert_eq!(observed.load(Ordering::SeqCst), 0);
        }
        for bytes in [
            vec![],
            b"{}".to_vec(),
            b"<html>not json</html>".to_vec(),
            vec![0xff],
        ] {
            assert_eq!(
                run(client().receive(Request::bytes(bytes, 4))).unwrap_err(),
                AiAssistantError::InvalidResponse
            );
        }
    }
    #[test]
    fn empty_translations_or_incomplete_response_envelopes_never_look_complete() {
        for v in [
            json!({"choices":[]}),
            json!({"choices":[{"message":{"role":"assistant"}}]}),
            complete(json!({"explanation_fr":"x"})),
            complete(json!({"explanation_fr":" ","explanation_en":"ok"})),
            complete(json!({"explanation_fr":"ok","explanation_en":" "})),
            complete(json!({"explanation_fr":"é".repeat(1025),"explanation_en":"ok"})),
            complete(json!({"explanation_fr":"ok","explanation_en":"a".repeat(2049)})),
        ] {
            assert_eq!(parse(&v).unwrap_err(), AiAssistantError::InvalidResponse);
        }
        for (k, v) in [
            ("role", json!("user")),
            ("tool_calls", json!([])),
            ("function_call", json!({})),
            ("refusal", json!("unavailable")),
            ("content", json!("{")),
        ] {
            let mut x = complete(message());
            x["choices"][0]["message"][k] = v;
            assert_eq!(parse(&x).unwrap_err(), AiAssistantError::InvalidResponse);
        }
        let valid = parse(&complete(
            json!({"explanation_fr":"é".repeat(1024),"explanation_en":"a".repeat(2048)}),
        ))
        .unwrap();
        assert_eq!(valid.explanation_fr.len(), 2048);
        assert_eq!(valid.explanation_en.len(), 2048);
        assert_eq!(valid.recommended_ttl_hours, None);
    }
    #[test]
    fn e001_interrupted_generation_cannot_be_a_complete_explanation_even_with_a_closed_json_prefix()
    {
        let mut input = complete(message());
        assert!(parse(&input).is_ok());
        input["choices"][0]["finish_reason"] = json!("length");
        assert!(
            parse(&input).is_err(),
            "finish_reason=length accepted as complete when the text already contains a JSON object"
        );
    }
    #[test]
    fn e002_advice_display_should_not_offer_more_hours_than_the_assistant_contract() {
        assert!(SYSTEM_PROMPT.contains("1..168"));
        for t in [1, 168, 169] {
            let mut v = message();
            v["recommended_ttl_hours"] = json!(t);
            let proposal = parse(&complete(v)).unwrap();
            let displayed = displayed_hours(proposal, None);
            if t <= 168 {
                assert_eq!(displayed, Some(t));
            } else {
                assert!(
                    displayed.is_none(),
                    "advertised maximum is 168, outgoing candidate is {displayed:?}"
                );
            }
        }
    }
    #[test]
    fn missing_hours_keep_local_default_while_out_of_domain_hours_are_filtered() {
        for (reported, expected) in [(None, Some(6)), (Some(0), None), (Some(721), None)] {
            let mut v = message();
            v["recommended_ttl_hours"] = json!(reported);
            let proposal = parse(&complete(v)).unwrap();
            assert_eq!(displayed_hours(proposal, Some(6)), expected);
        }
    }
    #[test]
    fn label_fits_128_utf16_units_without_cutting_the_last_scalar_or_the_model_id() {
        for kind in ["local-openai", "openai-compatible"] {
            let prefix = format!("{kind} (");
            let max = 128 - prefix.len() - 1;
            for size in [0, max - 1, max, max + 1, 200] {
                let item = Client {
                    provider_kind: kind.into(),
                    model: "a".repeat(size),
                    ..client()
                };
                assert_eq!(item.is_local_provider(), kind == "local-openai");
                assert_eq!(item.model(), "a".repeat(size));
                let label = item.provider_label();
                assert!(label.encode_utf16().count() <= 128);
                assert_eq!(
                    label,
                    if size <= max {
                        format!("{prefix}{})", item.model())
                    } else {
                        format!("{prefix}{}…)", "a".repeat(max - 1))
                    }
                );
            }
            let model = format!("{}🚀fin", "é".repeat(max - 2));
            let item = Client {
                provider_kind: kind.into(),
                model: model.clone(),
                ..client()
            };
            assert_eq!(
                item.provider_label(),
                format!("{prefix}{}…)", "é".repeat(max - 2))
            );
            assert_eq!(item.model(), model);
        }
    }
    #[test]
    fn model_labels_preserve_the_full_name_for_an_exact_utf16_fit() {
        let c = Client {
            provider_kind: "openai-compatible".into(),
            model: format!("{}🚀", "z".repeat(106)),
            ..client()
        };
        assert_eq!(c.provider_label().encode_utf16().count(), 128);
        assert!(c.provider_label().ends_with("🚀)"));
        assert!(!c.is_local_provider());
    }
}
mod local {
    use super::{JevError, Outcome, Redactor};
    struct LocalResponse;
    include!("src/jev/local.rs");
    fn response() -> Value {
        json!({"model":"sample","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":json!({"outcome":"review","reason":"Regular update"}).to_string()}}],"usage":{"prompt_tokens":12,"completion_tokens":9,"total_tokens":21,"prompt_tokens_details":{"cached_tokens":3}}})
    }
    fn parse(v: Value) -> Result<Value, JevError> {
        LocalResponse::parse(&serde_json::to_vec(&v).unwrap(), &Redactor::new(vec![]))
            .map(|(_, value)| value)
    }
    #[test]
    fn cumulative_usage_is_declared_and_the_cache_count_is_not_charged_twice() {
        for (a, b, cache) in [
            (0_u64, 0_u64, 0_u64),
            (12, 9, 12),
            (u64::MAX - 1, 1, 1),
            (9007199254740993, 8, 2),
        ] {
            let mut r = response();
            r["usage"] = json!({"prompt_tokens":a,"completion_tokens":b,"total_tokens":a+b,"prompt_tokens_details":{"cached_tokens":cache}});
            let m = parse(r).unwrap();
            assert_eq!(m["usage_provenance"], "provider_declared");
            assert_eq!(
                m["usage"],
                json!({"prompt_tokens":a,"completion_tokens":b,"total_tokens":a+b})
            );
            assert_eq!(m["model"], "sample");
        }
        let mut v = response();
        v.as_object_mut().unwrap().remove("usage");
        let m = parse(v).unwrap();
        assert_eq!(m["usage"], Value::Null);
        assert_eq!(m["usage_provenance"], Value::Null);
    }
    #[test]
    fn impossible_prompt_and_completion_totals_fail_explicitly() {
        for usage in [
            json!({"prompt_tokens":9,"completion_tokens":1,"total_tokens":9}),
            json!({"prompt_tokens":u64::MAX,"completion_tokens":1,"total_tokens":0}),
            json!({"prompt_tokens":11,"completion_tokens":10,"total_tokens":21,"prompt_tokens_details":{"cached_tokens":12}}),
            json!({"prompt_tokens":11,"completion_tokens":"10","total_tokens":21}),
        ] {
            let mut r = response();
            r["usage"] = usage;
            assert_eq!(parse(r).unwrap_err(), JevError::InvalidResponse);
        }
    }
    #[test]
    fn ordinary_reply_shapes_stop_reasons_and_unicode_boundaries() {
        for (field, bad) in [
            ("/choices/0/index", json!(1)),
            ("/choices/0/finish_reason", json!("length")),
            ("/choices/0/message/role", json!("user")),
            ("/choices/0/message/content", json!("incomplete")),
            ("/model", json!("")),
            ("/model", json!("z".repeat(129))),
            ("/model", json!("ab\ncd")),
            ("/choices", json!([])),
        ] {
            let mut v = response();
            *v.pointer_mut(field).unwrap() = bad;
            assert_eq!(parse(v).unwrap_err(), JevError::InvalidResponse);
        }
        for k in ["tool_calls", "function_call", "refusal"] {
            let mut v = response();
            v["choices"][0]["message"][k] = json!({});
            assert_eq!(parse(v).unwrap_err(), JevError::InvalidResponse);
        }
        for (reason, valid) in [
            ("é".repeat(256), true),
            ("é".repeat(257), false),
            ("first\nsecond".into(), false),
            (" ".into(), false),
        ] {
            let mut v = response();
            v["choices"][0]["message"]["content"] = json!({"outcome":"review","reason":reason})
                .to_string()
                .into();
            assert_eq!(parse(v).is_ok(), valid);
        }
    }
}
#[test]
fn transport_counts_complete_chunks_only_with_and_without_content_length() {
    for n in [0, 1, 65535, 65536, 65537] {
        let data = vec![b'r'; n];
        for known in [true, false] {
            let mut r = Request::bytes(data.clone(), 2047);
            r.declared = known.then_some(n as u64);
            let out = run(transport::receive(r, None));
            if n <= 65536 {
                assert_eq!(out.unwrap(), data);
            } else {
                let failure = out.unwrap_err();
                assert_eq!(failure.error, JevError::ResponseTooLarge);
                assert_eq!(failure.diagnostic(), None);
            }
        }
    }
    for size in [65533, 65534, 65535] {
        let value = "r".repeat(size);
        let result = transport::bounded_json(&value);
        assert_eq!(result.is_ok(), size + 2 <= 65536);
        if let Ok(bytes) = result {
            assert_eq!(bytes.len(), size + 2);
        }
    }
    assert_eq!(
        transport::bounded_json(&"\n".repeat(32768)).unwrap_err(),
        JevError::RequestTooLarge
    );
}
#[test]
fn ordinary_interruptions_report_the_exact_stage_of_the_last_reply() {
    for (point, phase, status) in [
        ("send", TransportPhase::Send, None),
        ("disconnect", TransportPhase::ResponseBody, Some(200)),
    ] {
        let mut input = Request::bytes(vec![0; 4], 1);
        input.problem = Some(point);
        let err = run(transport::receive(input, None)).unwrap_err();
        let diag = err.diagnostic().unwrap();
        assert_eq!((diag.phase, diag.http_status), (phase, status));
        assert!(!err.is_timeout());
    }
    let mut input = Request::bytes(vec![], 1);
    input.status = 429;
    let err = run(transport::receive(input, None)).unwrap_err();
    assert_eq!(err.diagnostic().unwrap().kind, TransportKind::HttpStatus);
    assert_eq!(err.diagnostic().unwrap().http_status, Some(429));
}
#[test]
fn e003_timeout_after_a_body_chunk_should_identify_the_body_stage() {
    for stage in ["before_headers", "body_pending"] {
        let mut input = Request::bytes(vec![1; 5], 1);
        input.problem = Some(stage);
        let seen = input.seen.clone();
        let err = run(transport::receive(input, Some(Duration::from_millis(40)))).unwrap_err();
        assert!(err.is_timeout());
        let d = err.diagnostic().unwrap();
        if stage == "before_headers" {
            assert_eq!(seen.load(Ordering::SeqCst), 0);
            assert_eq!(d.phase, TransportPhase::Send);
        } else {
            assert_eq!(seen.load(Ordering::SeqCst), 2);
            assert_eq!(
                (d.phase, d.http_status),
                (TransportPhase::ResponseBody, Some(200)),
                "first chunk received, second awaited at outer deadline"
            );
        }
    }
}
#[test]
fn declared_model_name_and_usage_are_read_without_replacing_unknown_usage_with_zero() {
    let mut value = json!({"model":"sample","answers":{"execution_policy":{"type":"choice","choice":"review","confidence":0.95}}});
    let response = parse_answer(&value, 0.5).unwrap();
    assert_eq!(response.model, "sample");
    assert_eq!(response.usage, Value::Null);
    for n in [0, 1, 128, 129] {
        value["model"] = json!("m".repeat(n));
        value["usage"] = json!({"input_tokens":11,"output_tokens":5});
        let out = parse_answer(&value, 0.5);
        if n == 0 || n > 128 {
            assert!(out.is_err());
        } else {
            assert_eq!(
                out.unwrap().usage,
                json!({"input_tokens":11,"output_tokens":5})
            );
        }
    }
}
'''

if __name__ == '__main__':
    sys.exit(main())
