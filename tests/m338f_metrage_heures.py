"""Offline branch tests against the checked-out AI-Guard Rust code: heures.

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


SUPPORT = ['src/guard_v1/wire.rs']
DEPS_NEEDED = ['serde', 'serde_json', 'tokio', 'rusqlite', 'anyhow', 'axum', 'uuid', 'chrono']
SPANS = {'src/audit/human_usage.rs': [(198, 221)],
 'src/api/human/admin.rs': [(9, 26), (162, 222), (260, 319)],
 'src/api/human/m321_suite.rs': [(3452, 3480),
                                 (3489, 3535),
                                 (3564, 3569),
                                 (3592, 3608),
                                 (3612, 3721)],
 'src/control.rs': [(39, 45), (47, 47), (128, 128), (378, 401)],
 'src/guard_v1/wire.rs': [(942, 947)],
 'src/api/human.rs': [(1988, 2008), (3281, 3290), (3352, 3360)],
 'src/audit/human/guard_telemetry.rs': [(424, 473)],
 'src/audit/human/trends.rs': [(8, 52), (85, 105)]}
ADAPTERS = {'src/audit/human_usage.rs': {197: 'fn '
                                   'read_page(tx:&Connection,after:Option<&str>,limit:usize)->anyhow::Result<Page>{',
                              222: 'Ok(Page{page:Rows{items,has_more},after_attempt_id:position})}'},
 'src/api/human/admin.rs': {161: 'fn list(query:KeysetQuery,page: Page)->ApiResult<Rows>{',
                            320: 'Ok(body)}'},
 'src/api/human/m321_suite.rs': {3488: 'fn report(query:UsageExportQueryV1,mut page:Page,mut '
                                       'next:impl '
                                       'FnMut(&str)->ApiResult<Page>)->ApiResult<Response>{',
                                 3570: 'let next_page=next(next_after.as_str())?;',
                                 3722: '}'},
 'src/api/human.rs': {1987: 'impl Request { fn validated(&self)->ApiResult<Request>{',
                      2009: 'Ok(Request{from_ts,to_ts})}}',
                      3280: 'fn journal(key:&Request,items:&mut Vec<JournalLine>){',
                      3291: 'items.retain(|m|{',
                      3361: 'true});}'}}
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
    with tempfile.TemporaryDirectory(prefix="m338f-metrage-heures-") as dirname:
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
#![allow(dead_code, unused_imports, unused_variables)]
use axum::{
    Json,
    body::{Body, to_bytes},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, TimeDelta, TimeZone, Utc};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
mod guard_v1 {
    pub mod wire {
        include!("src/guard_v1/wire.rs");
    }
}
mod control {
    use super::*;
    include!("src/control.rs");
}
mod usage {
    use super::*;
    use control::*;
    type ApiResult<T> = Result<T, &'static str>;
    fn invalid_request() -> &'static str {
        "invalid"
    }
    fn invalid_m321_request() -> &'static str {
        "invalid"
    }
    #[derive(Clone, Debug)]
    struct Rows {
        items: Vec<AllocationV1>,
        has_more: bool,
    }
    #[derive(Clone, Debug)]
    struct Page {
        page: Rows,
        after_attempt_id: Option<String>,
    }
    struct Request {
        from_ts: Option<String>,
        to_ts: Option<String>,
    }
    struct JournalLine {
        received_at: String,
    }
    fn clean_opt(raw: &Option<String>, _: usize) -> ApiResult<Option<String>> {
        Ok(raw.clone())
    }
    include!("src/audit/human_usage.rs");
    include!("src/api/human/admin.rs");
    include!("src/api/human/m321_suite.rs");
    include!("src/api/human.rs");
    include!("src/audit/human/trends.rs");
    include!("src/audit/human/guard_telemetry.rs");

    fn database() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
        "CREATE TABLE worker_allocations(attempt_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)",
    )
    .unwrap();
        c
    }
    fn uid(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }
    fn sample(n: u128) -> AllocationV1 {
        AllocationV1 {
            attempt_id: uid(n).to_string(),
            worker_id: uid(n + 1_000_000).to_string(),
            terminal_observation_id: uid(n + 2_000_000).to_string(),
            started_at: "2026-12-31T23:59:59Z".into(),
            finished_at: "2027-01-01T00:00:00Z".into(),
            duration_ns: "1000000000".into(),
            cpu_millicore_nanoseconds: "1000000000000".into(),
            memory_byte_nanoseconds: "536870912000000000".into(),
            method_version: 1,
            billable: false,
            source: AllocationSourceV1 {
                authority_id: format!("fixture-{n}"),
                runtime_kind: RuntimeKindV1::Docker,
                container_id: format!("demo-{n}"),
                spec_hash: "b".repeat(64),
                provenance: AllocationProvenanceV1::Observed,
            },
        }
    }
    fn store(c: &Connection, x: &AllocationV1) {
        c.execute(
            "INSERT INTO worker_allocations VALUES (?1,?2)",
            params![x.attempt_id, serde_json::to_string(x).unwrap()],
        )
        .unwrap();
    }
    fn populated(n: u128) -> Connection {
        let c = database();
        c.execute_batch("BEGIN").unwrap();
        {
            let mut q = c
                .prepare("INSERT INTO worker_allocations VALUES (?1,?2)")
                .unwrap();
            for i in 1..=n {
                let x = sample(i);
                q.execute(params![x.attempt_id, serde_json::to_string(&x).unwrap()])
                    .unwrap();
            }
        }
        c.execute_batch("COMMIT").unwrap();
        c
    }
    fn materialize(resp: Response) -> (u16, axum::http::HeaderMap, String) {
        let (parts, body) = resp.into_parts();
        let bytes = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(to_bytes(body, usize::MAX))
            .unwrap();
        (
            parts.status.as_u16(),
            parts.headers,
            String::from_utf8(bytes.to_vec()).unwrap(),
        )
    }
    fn send(c: &Connection, v: Value) -> ApiResult<Response> {
        let query = serde_json::from_value(v).map_err(|_| "query")?;
        let first = read_page(c, None, 100).map_err(|_| "page")?;
        report(query, first, |after| {
            read_page(c, Some(after), 100).map_err(|_| "page")
        })
    }
    fn exported(c: &Connection, v: Value) -> Value {
        let (status, headers, body) = materialize(send(c, v).unwrap());
        assert_eq!(status, 200);
        assert!(
            headers[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("application/json")
        );
        serde_json::from_str(&body).unwrap()
    }
    fn listed(c: &Connection, v: Value) -> ApiResult<Rows> {
        let query = serde_json::from_value(v).map_err(|_| "query")?;
        list(query, read_page(c, None, 100).map_err(|_| "page")?)
    }
    fn counts(c: &Connection, v: Value) -> (usize, u64) {
        (
            listed(c, v.clone()).unwrap().items.len(),
            exported(c, v)["requests_total"].as_u64().unwrap(),
        )
    }
    #[test]
    fn r002_midnight_and_the_last_nanosecond_are_selected_by_finish_time_on_both_routes() {
        let c = populated(1);
        for (from, to, count) in [
            ("2026-12-31T23:59:59Z", "2026-12-31T23:59:59.999999999Z", 0),
            ("2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z", 1),
            ("2027-01-01T01:00:00+01:00", "2026-12-31T19:00:00-05:00", 1),
            ("2027-01-01T00:00:00.000000001Z", "2027-01-01T11:00:00Z", 0),
        ] {
            assert_eq!(
                counts(&c, json!({"period":"custom","from_ts":from,"to_ts":to})),
                (count, count as u64)
            );
        }
    }
    #[test]
    fn r003_and_r016_overlong_workspace_or_trace_is_refused_by_list_and_export() {
        let c = populated(1);
        for key in ["ws", "trace"] {
            for label in ["é".repeat(64), "a".repeat(128)] {
                let mut v = json!({"period":"custom"});
                v[key] = json!(label);
                assert_eq!(counts(&c, v), (0, 0));
            }
            for label in ["é".repeat(65), "a".repeat(129)] {
                let mut v = json!({"period":"custom"});
                v[key] = json!(label);
                assert_eq!(listed(&c, v.clone()).unwrap_err(), "invalid");
                assert_eq!(send(&c, v).unwrap_err(), "invalid");
            }
        }
    }
    #[test]
    fn r004_unsupported_period_or_format_is_not_a_valid_monthly_export() {
        let c = populated(1);
        for p in ["1d", "1m", "week"] {
            assert_eq!(listed(&c, json!({"period":p})).unwrap_err(), "invalid");
            assert_eq!(send(&c, json!({"period":p})).unwrap_err(), "invalid");
        }
        assert_eq!(send(&c, json!({"format":"xlsx"})).unwrap_err(), "invalid");
        assert!(listed(&c, json!({"sort":"duration_ns:sideways"})).is_err());
    }
    #[test]
    fn r005_rd018_inverted_or_bad_periods_fail_across_usage_and_journal() {
        let c = populated(1);
        for (from, to) in [
            ("2027-01-01T01:00:00+01:00", "2027-01-01T00:59:59+01:00"),
            ("2027-01-01T00:00:00.000000001Z", "2027-01-01T00:00:00Z"),
            ("2027-02-29T00:00:00Z", "2027-03-01T00:00:00Z"),
            ("2027-01-01T00:00:00Z", "not-a-date"),
        ] {
            let v = json!({"from_ts":from,"to_ts":to});
            assert_eq!(listed(&c, v.clone()).unwrap_err(), "invalid");
            assert_eq!(send(&c, v).unwrap_err(), "invalid");
            let r = Request {
                from_ts: Some(from.into()),
                to_ts: Some(to.into()),
            };
            assert!(r.validated().is_err());
        }
    }
    #[test]
    fn r015_malformed_start_or_finish_cannot_qualify_for_a_period() {
        let c = populated(1);
        let mut a = sample(2);
        a.started_at = "unavailable".into();
        store(&c, &a);
        let mut b = sample(3);
        b.finished_at = "unavailable".into();
        store(&c, &b);
        assert_eq!(
            counts(&c, json!({"from_ts":"2026-01-01T00:00:00Z"})),
            (1, 1)
        );
        assert_eq!(counts(&c, json!({"to_ts":"2027-01-01T00:00:00Z"})), (1, 1));
    }
    #[test]
    fn rolling_windows_select_the_expected_allocations_near_day_boundaries() {
        let c = database();
        let now = Utc::now();
        for (i, d) in [0, 6, 8, 29, 31, 89, 91].into_iter().enumerate() {
            let mut a = sample(i as u128 + 1);
            a.finished_at = (now - TimeDelta::days(d)).to_rfc3339();
            a.started_at = (now - TimeDelta::days(d) - TimeDelta::seconds(1)).to_rfc3339();
            store(&c, &a);
        }
        for (period, n) in [("7d", 2), ("30d", 4), ("90d", 6), ("custom", 7)] {
            assert_eq!(counts(&c, json!({"period":period})), (n, n as u64));
        }
        assert_eq!(
            counts(&c, json!({"period":"7d","to_ts":now.to_rfc3339()})),
            (7, 7)
        );
        assert_eq!(
            counts(
                &c,
                json!({"period":"7d","from_ts":(now-TimeDelta::days(9)).to_rfc3339()})
            ),
            (3, 3)
        );
    }
    #[test]
    fn all_decimal_sorts_keep_integers_above_the_javascript_precision_boundary() {
        let c = database();
        for n in 1..=4 {
            let mut row = sample(n);
            row.duration_ns = (9007199254740991u128 + n).to_string();
            row.cpu_millicore_nanoseconds = (u128::MAX - n).to_string();
            row.memory_byte_nanoseconds = (n * 2).to_string();
            if n == 3 {
                row.source.runtime_kind = RuntimeKindV1::Podman;
            }
            store(&c, &row);
        }
        for (field, asc) in [
            ("duration_ns", true),
            ("cpu_millicore_nanoseconds", false),
            ("memory_byte_nanoseconds", true),
        ] {
            for direction in ["asc", "desc"] {
                let rows = listed(&c, json!({"sort":format!("{field}:{direction}")}))
                    .unwrap()
                    .items;
                let first = if asc == (direction == "asc") { 1 } else { 4 };
                assert_eq!(rows[0].attempt_id, uid(first).to_string());
            }
        }
        for (ws, n) in [
            ("fIXTURE-1", 1),
            ("docker", 3),
            ("podman", 1),
            ("unknown", 0),
            (" ", 4),
        ] {
            assert_eq!(
                counts(&c, json!({"period":"custom","ws":ws})),
                (n, n as u64)
            );
        }
        for id in [uid(2), uid(1000002)] {
            assert_eq!(
                counts(&c, json!({"period":"custom","trace":id.to_string()})),
                (1, 1)
            );
        }
    }
    #[test]
    fn an_export_includes_results_past_an_empty_filtered_first_page() {
        let c = populated(201);
        let v = json!({"period":"custom","trace":uid(201).to_string()});
        let first = listed(&c, v.clone()).unwrap();
        assert!(first.items.is_empty() && first.has_more);
        let doc = exported(&c, v);
        assert_eq!(doc["requests_total"], 1);
        assert_eq!(doc["blocked_count"], 0);
        assert_eq!(doc["items"][0]["attempt_id"], uid(201).to_string());
        assert_eq!(doc["truncated"], false);
    }
    #[test]
    fn sqlite_export_counts_every_observation_once_on_the_last_partial_page() {
        for count in [0, 1, 99, 100, 101, 200, 201] {
            let c = populated(count);
            let doc = exported(&c, json!({"period":"custom"}));
            assert_eq!(doc["blocked_count"], 0);
            assert_eq!(doc["truncated"], false);
            assert_eq!(doc["requests_total"], count as u64);
            let items = doc["items"].as_array().unwrap();
            assert_eq!(items.len(), count as usize);
            assert!(
                items
                    .iter()
                    .enumerate()
                    .all(|(i, a)| a["attempt_id"] == uid(i as u128 + 1).to_string()
                        && a["billable"] == false)
            );
            let (status, headers, body) =
                materialize(send(&c, json!({"period":"custom","format":"csv"})).unwrap());
            assert_eq!(status, 200);
            assert_eq!(body.lines().count(), count as usize + 1);
            assert_eq!(headers[header::CONTENT_TYPE], "text/csv; charset=utf-8");
            assert!(
                body.lines()
                    .skip(1)
                    .all(|s| s.contains(",false,1000000000,1000000000000,536870912000000000,"))
            );
        }
    }
    #[test]
    fn a_missing_next_page_and_an_interrupted_scan_are_not_reported_as_complete() {
        let c = populated(101);
        let mut p = read_page(&c, None, 100).unwrap();
        let q = || serde_json::from_value(json!({"period":"custom"})).unwrap();
        let r = report(q(), p.clone(), |_| Err("interrupted"));
        assert_eq!(r.unwrap_err(), "interrupted");
        p.after_attempt_id = None;
        let r = report(q(), p, |_| panic!("missing continuation must not be used")).unwrap();
        let v: Value = serde_json::from_str(&materialize(r).2).unwrap();
        assert_eq!(v["truncated"], true);
        assert_eq!(v["requests_total"], 100);
    }
    #[test]
    fn f005_the_csv_must_signal_the_same_partial_result_as_json_at_500_pages() {
        let c = populated(50_001);
        let q = json!({"period":"custom","trace":uid(50_001).to_string()});
        let last = read_page(&c, Some(&uid(50_000).to_string()), 100).unwrap();
        assert_eq!(last.page.items.len(), 1);
        assert_eq!(last.page.items[0].attempt_id, uid(50_001).to_string());
        let document = exported(&c, q.clone());
        assert_eq!(document["requests_total"], 0);
        assert_eq!(document["truncated"], true);
        let mut csv = q;
        csv["format"] = json!("csv");
        let (status, headers, body) = materialize(send(&c, csv).unwrap());
        let signal = headers
            .iter()
            .any(|(k, v)| format!("{k}:{v:?}").contains("truncat"))
            || body.contains("truncat");
        assert!(
            status != 200 || signal || body.contains(&uid(50_001).to_string()),
            "50,001st match unseen, JSON truncated=true but CSV status {status}, {} data lines and no indication",
            body.lines().count() - 1
        );
    }
    #[test]
    fn f006_unpriced_observations_must_not_publish_a_numeric_estimated_amount() {
        let c = populated(2);
        let doc = exported(&c, json!({"period":"custom"}));
        assert_eq!(doc["requests_total"], 2);
        assert!(
            doc["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|v| v["billable"] == false)
        );
        assert!(
            doc.get("estimated_cost_eur").is_none_or(|v| v.is_null()),
            "no pricing data or rate, yet estimated_cost_eur={}",
            doc["estimated_cost_eur"]
        );
    }
    #[test]
    // Fault injection, outside the ordered SQLite reader's contract.
    // Keep this separate from regressions observed against the native reader.
    fn injected_repeated_page_should_not_count_the_same_attempt_twice() {
        let c = populated(101);
        let p = read_page(&c, None, 100).unwrap();
        let q = serde_json::from_value(json!({"period":"custom"})).unwrap();
        let mut calls = 0;
        let reply = report(q, p.clone(), |_| {
            calls += 1;
            Ok(p.clone())
        });
        assert_eq!(calls, 1);
        let Ok(resp) = reply else { return };
        let doc: Value = serde_json::from_str(&materialize(resp).2).unwrap();
        assert_eq!(doc["truncated"], true);
        let unique = doc["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["attempt_id"].as_str().unwrap())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            doc["requests_total"],
            unique.len(),
            "a repeated page from a simulated reader was appended before the progress check"
        );
    }
    #[test]
    fn r019_invalid_millisecond_clocks_never_invent_the_current_time() {
        for raw in [i64::MAX, i64::MIN] {
            assert_eq!(format_rfc3339_ms(raw), "unavailable");
        }
        for ms in [-1001, -1, 0, 1, 1001, 1798761600000] {
            assert_eq!(
                DateTime::parse_from_rfc3339(&format_rfc3339_ms(ms))
                    .unwrap()
                    .timestamp_millis(),
                ms
            );
        }
    }
    #[test]
    fn exact_histogram_intervals_and_unknown_prefixes_across_leap_day() {
        let end = DateTime::parse_from_rfc3339("2028-03-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        for (w, n, width) in [
            (TrendWindow::Hour, 12, 5),
            (TrendWindow::SixHours, 12, 30),
            (TrendWindow::Day, 24, 60),
            (TrendWindow::Week, 7, 1440),
        ] {
            assert_eq!(window_layout(w), (n, TimeDelta::minutes(width)));
            assert_eq!(window_layout(w), w.layout());
            let xs = buckets(w, end, None);
            assert_eq!(xs.len(), n as usize);
            assert!(xs.windows(2).all(|pair| pair[0].end_at == pair[1].start_at));
            assert_eq!(xs.last().unwrap().end_at, end);
            assert!(
                xs.iter()
                    .all(|x| matches!(x.observation, Observation::Complete(_)))
            );
            let partial = buckets(w, end, Some(xs[1].start_at));
            assert_eq!(
                partial
                    .iter()
                    .filter(|x| matches!(x.observation, Observation::Indeterminate(_)))
                    .count(),
                2
            );
        }
    }
    #[test]
    fn timing_percentiles_round_to_one_decimal_place_and_empty_samples_remain_unknown() {
        assert_eq!(latency_percentiles(&mut []), (None, None));
        assert_eq!(
            latency_percentiles(&mut [95, 1500, 1249, 600]),
            (Some(0.6), Some(1.5))
        );
        let mut v = (1..=100).rev().map(|x| x * 1000).collect::<Vec<_>>();
        assert_eq!(latency_percentiles(&mut v), (Some(50.0), Some(95.0)));
        assert_eq!(truncate_chars("é☕🚀fin", 3), "é☕");
        assert_eq!(truncate_chars("é☕🚀fin", 4), "é☕🚀");
    }
    #[test]
    fn chronological_journal_matching_includes_only_the_exact_closed_interval() {
        let req = Request {
            from_ts: Some("2027-01-01T01:00:00+01:00".into()),
            to_ts: Some("2026-12-31T19:00:00-05:00".into()),
        };
        let mut lines = [
            "2026-12-31T23:59:59.999999999Z",
            "2027-01-01T00:00:00Z",
            "2027-01-01T00:00:00.000000001Z",
        ]
        .into_iter()
        .map(|s| JournalLine {
            received_at: s.into(),
        })
        .collect::<Vec<_>>();
        journal(&req.validated().unwrap(), &mut lines);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].received_at, "2027-01-01T00:00:00Z");
        let mut copy = vec![JournalLine {
            received_at: "2028-01-01T00:00:00Z".into(),
        }];
        journal(
            &Request {
                from_ts: None,
                to_ts: None,
            }
            .validated()
            .unwrap(),
            &mut copy,
        );
        assert_eq!(copy.len(), 1);
    }

    #[test]
    fn the_next_sqlite_page_always_contains_strictly_new_attempts() {
        let c = populated(201);
        let mut page = read_page(&c, None, 100).unwrap();
        let mut count = page.page.items.len();
        while page.page.has_more {
            let prev = page.after_attempt_id.clone().unwrap();
            page = read_page(&c, Some(&prev), 100).unwrap();
            assert!(page.page.items.iter().all(|i| i.attempt_id > prev));
            count += page.page.items.len();
        }
        assert_eq!(count, 201);
    }
}
'''

if __name__ == '__main__':
    sys.exit(main())
