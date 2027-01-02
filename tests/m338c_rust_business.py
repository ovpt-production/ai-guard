"""Offline branch tests against the checked-out AI-Guard Rust code.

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
    ranges[path] = keep


def sources(work):
    project(work, "src/aifm/model.rs", [(1,897)])
    project(work, "src/aifm/warm_pool.rs", [(1,2514)])
    project(work, "src/runtime/kubernetes/runtime_class.rs", [(25,29)])
    project(work, "src/guard_v1/wire.rs", [(942,947)])
    project(work, "src/aifm/persistent_workspaces.rs",
            [(46,57),(63,63),(83,121),(134,249),(431,469),(1125,1358),(1669,1672)])
    project(work, "src/broker_registry.rs", [(30,118),(182,199),(250,309),(328,367)], {368:"}"})
    project(work, "src/audit/session_message/timeline.rs", [(53,62)])
    project(work, "src/control.rs", [(39,47),(128,128),(223,254),(378,408),(417,453)])
    project(work, "src/audit/worker_admission.rs", [(134,146)])
    project(work, "src/identity/summary.rs", [(12,80),(155,165)])
    project(work, "src/audit/human_summary.rs", [(20,20),(55,70),(250,263),(492,545)])
    project(work, "src/audit/human_usage.rs", [(51,60),(198,221)], {
        197:"fn page(tx:&Connection,after:Option<&str>,limit:usize)->anyhow::Result<Page>{",
        222:"Ok(Page{page:Body{items,has_more},after:position})}",
    })
    project(work, "src/audit/human/trends.rs", [(6,52),(85,105)])
    project(work, "src/audit/human/guard_telemetry.rs", [(424,532)])
    project(work, "src/api/human/admin.rs", [(162,222),(260,319)], {
        161:"fn list(query: Query,page: Page)->ApiResult<Body>{",
        320:"Ok(body)}",
    })
    project(work, "src/api/human/m321_suite.rs",
            [(58,58),(618,630),(704,744),(993,1001),(3435,3463),(3472,3518),(3587,3666),(3680,3691)], {
                703:"fn batch(req: BatchDecideRequestV1)->ApiResult<(Vec<String>,String,String)>{",
                745:"Ok((unique_ids,batch_id,normalized_decision.to_owned()))}",
                3471:"fn export(query:UsageExportQueryV1,page:Page)->ApiResult<Value>{",
                3667:"return Ok(Value::String(csv))}",
                3692:"Ok(payload)}",
            })
    project(work, "src/audit/human/m321_suite.rs",
            [(20,22),(24,24),(110,124),(133,146),(158,214),(284,388),(563,659),(688,722)], {
                283:"fn history(tx:&Connection,owner_principal_id:&str,principal_key:&str)->anyhow::Result<Vec<PersonalUnlockRequestItemV1>>{",
                389:"Ok(requests)}",
                562:"fn pending(tx:&Connection,owner_principal_id_filter:Option<&str>)->anyhow::Result<Vec<PersonalUnlockRequestItemV1>>{let can_review_tenant=true;let caller_id=\"\";let caller_key=\"\";",
                660:"}",
                687:"fn find_receipt(tx:&Connection,idempotency_key:&str,slug:&str)->anyhow::Result<Option<StoredProvisionedWorkspaceReceiptV1>>{",
                723:"}",
            })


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
    (target/"mesures.json").write_text(json.dumps(per_file,indent=2)+"\n")
    print("LLVM business conditions (isolated):",
          sum(v["covered"] for v in per_file.values()),"/",sum(v["total"] for v in per_file.values()))


def main():
    if bool(LLVM)!=bool(REPORT):
        raise SystemExit("Set M338_LLVM and M338_REPORT together")
    with tempfile.TemporaryDirectory(prefix="m338c-rust-business-") as dirname:
        work=Path(dirname).resolve()
        sources(work)
        for name, body in CHECKS.items():
            (work/(name+"_checks.rs")).write_text(body)
        harness=work/"run.rs"
        harness.write_text(RUST)
        binary=work/"observations"
        env={**os.environ,"TMPDIR":str(work)}
        args=[RUSTC,"--edition=2024","--test",harness,"-L","dependency="+str(DEPS),"-o",binary]
        if LLVM:
            args.extend(["-C","instrument-coverage","-Zcoverage-options=branch"])
            env.update(RUSTC_BOOTSTRAP="1",LLVM_PROFILE_FILE=str(work/"%m-%p.profraw"))
        for dep in ["anyhow","axum","chrono","reqwest","rusqlite","serde","serde_json","tempfile","uuid"]:
            args.extend(["--extern",dep+"="+extern(dep)])
        subprocess.run(args,cwd=work,env=env,check=True)
        status=subprocess.run([binary,"--test-threads=1","--format","pretty"],cwd=work,env=env)
        if LLVM:
            measure(work,binary,env)
        return status.returncode


RUST=r'''
#![allow(dead_code, unused_imports, unused_variables)]
use anyhow::Context;
use chrono::{DateTime, Duration as ChronoDuration, TimeDelta, TimeZone, Utc};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;
fn uid(x: u128) -> Uuid {
    Uuid::from_u128(x)
}
fn dig() -> String {
    format!("sha256:{}", "a".repeat(64))
}
mod runtime {
    pub mod kubernetes {
        include!("src/runtime/kubernetes/runtime_class.rs");
    }
}
mod guard_v1 {
    pub mod wire {
        include!("src/guard_v1/wire.rs");
    }
}
#[path = "src/aifm"]
mod aifm {
    #[path = "model.rs"]
    pub mod model;
    #[path = "warm_pool.rs"]
    pub mod pool;
}
mod control {
    use super::*;
    include!("src/control.rs");
}
mod broker_registry {
    use super::*;
    include!("src/broker_registry.rs");
}
mod timeline {
    use super::*;
    include!("src/audit/session_message/timeline.rs");
}
mod workspace {
    use super::*;
    include!("src/aifm/persistent_workspaces.rs");
}
mod admission {
    use super::*;
    use crate::control::*;
    pub(crate) struct LaunchSpecV1 {
        cpu_millis: u32,
        memory_bytes: u64,
        timeout_seconds: u32,
    }
    include!("src/audit/worker_admission.rs");
    include!("worker_admission_checks.rs");
}
mod summary {
    use super::*;
    use crate::control::*;
    type SummaryCountsV1 = BTreeMap<String, String>;
    include!("src/identity/summary.rs");
    include!("src/audit/human_summary.rs");
    include!("human_summary_checks.rs");
}
mod telemetry {
    use super::*;
    include!("src/audit/human/trends.rs");
    include!("src/audit/human/guard_telemetry.rs");
    include!("guard_telemetry_checks.rs");
}
mod cases {
    use super::*;
    use crate::control::*;
    use crate::guard_v1::wire::is_forbidden_bidi_char;
    const HUMAN_MAX_PAGE_ITEMS: usize = 100;
    type ApiResult<T> = Result<T, &'static str>;
    fn invalid_request() -> &'static str {
        "invalid_request"
    }
    fn invalid_m321_request() -> &'static str {
        "invalid_request"
    }
    #[derive(Deserialize, Default)]
    struct Query {
        period: Option<String>,
        from_ts: Option<String>,
        to_ts: Option<String>,
        ws: Option<String>,
        trace: Option<String>,
        sort: Option<String>,
    }
    #[derive(Debug, Clone)]
    struct Body {
        items: Vec<AllocationV1>,
        has_more: bool,
    }
    #[derive(Debug, Clone)]
    struct Page {
        page: Body,
        after: Option<String>,
    }
    #[derive(Deserialize)]
    struct Event {
        data: Value,
    }
    include!("src/audit/human_usage.rs");
    include!("src/api/human/admin.rs");
    include!("src/api/human/m321_suite.rs");
    include!("src/audit/human/m321_suite.rs");
    include!("m321_suite_checks.rs");
}
'''

CHECKS = {}
CHECKS["worker_admission"]=r'''
#[test]
fn quota_limits_are_inclusive_except_for_the_last_free_slot() {
    let q = QuotaPolicyV1::default();
    assert!(q.validate().is_ok());
    let ask = LaunchSpecV1 {
        cpu_millis: 50,
        memory_bytes: 400,
        timeout_seconds: 3600,
    };
    let exact = QuotaUsageV1 {
        policy: q.clone(),
        held_workers: 2,
        held_cpu_millis: 5950,
        held_memory_bytes: q.max_memory_bytes - 400,
    };
    assert!(fits_quota(&ask, &exact));
    for excess in [
        QuotaUsageV1 {
            held_workers: 3,
            ..exact.clone()
        },
        QuotaUsageV1 {
            held_cpu_millis: 5951,
            ..exact.clone()
        },
        QuotaUsageV1 {
            held_cpu_millis: u64::MAX,
            ..exact.clone()
        },
        QuotaUsageV1 {
            held_memory_bytes: q.max_memory_bytes - 399,
            ..exact.clone()
        },
        QuotaUsageV1 {
            held_memory_bytes: u64::MAX,
            ..exact.clone()
        },
    ] {
        assert!(!fits_quota(&ask, &excess));
    }
    assert!(!fits_quota(
        &LaunchSpecV1 {
            timeout_seconds: 3601,
            ..ask
        },
        &exact
    ));
    let valid = QuotaPolicyV1 {
        version: 1,
        max_active_workers: 100,
        max_cpu_millis: 200000,
        max_memory_bytes: 100 * 1024 * 1024 * 1024,
        max_timeout_seconds: 86400,
    };
    valid.validate().unwrap();
    for invalid in [
        QuotaPolicyV1 {
            version: 2,
            ..valid.clone()
        },
        QuotaPolicyV1 {
            max_active_workers: 101,
            ..valid.clone()
        },
        QuotaPolicyV1 {
            max_cpu_millis: 200001,
            ..valid.clone()
        },
        QuotaPolicyV1 {
            max_memory_bytes: 100 * 1024 * 1024 * 1024 + 1,
            ..valid.clone()
        },
        QuotaPolicyV1 {
            max_timeout_seconds: 0,
            ..valid.clone()
        },
        QuotaPolicyV1 {
            max_timeout_seconds: 86401,
            ..valid.clone()
        },
    ] {
        assert!(invalid.validate().is_err());
    }
}
'''

CHECKS["human_summary"]=r'''
pub fn total(db: &Connection, a: Option<&str>, b: &str) -> anyhow::Result<SummaryUsageV1> {
    match usage(db, a, b)? {
        SummarySectionV1::Ready {
            coverage: SummaryCoverageV1::CompleteRegistry,
            data,
        } => Ok(data),
        _ => anyhow::bail!("missing summary"),
    }
}
#[test]
fn quantities_and_closed_windows_are_independent() {
    for (wire, days) in [
        ("24h", Some(1)),
        ("7d", Some(7)),
        ("30d", Some(30)),
        ("all", None),
    ] {
        let d: SummaryWindowV1 = serde_json::from_value(json!(wire)).unwrap();
        assert_eq!(d.duration(), days.map(TimeDelta::days));
    }
    assert_eq!(counts([("cpu".into(), 2), ("cpu".into(), 3)])["cpu"], "5");
    assert_eq!(label(&RuntimeKindV1::Podman).unwrap(), "podman");
    assert!(label(&42).is_err());
    assert!(matches!(
        quota_usage_gate::<u32>(false, false),
        Some(SummarySectionV1::NotGranted)
    ));
    assert!(matches!(
        quota_usage_gate::<u32>(true, false),
        Some(SummarySectionV1::Unavailable {
            code: SummaryUnavailableV1::MigrationRequired
        })
    ));
    assert!(quota_usage_gate::<u32>(true, true).is_none());
}
#[test]
fn exact_cost_and_utc_boundaries() {
    let db = crate::cases::database();
    for (i, time) in [
        "2026-12-31T23:59:59.999Z",
        "2027-01-01T01:00:00+01:00",
        "2027-01-02T00:00:00.000Z",
        "2027-01-02T00:00:00.001Z",
    ]
    .iter()
    .enumerate()
    {
        let mut a = crate::cases::allocation(i as u128 + 1);
        a.finished_at = time.to_string();
        a.duration_ns = "9007199254740993".into();
        crate::cases::insert(&db, &a);
    }
    let from = "2027-01-01T00:00:00Z";
    let to = "2027-01-02T00:00:00Z";
    let x = total(&db, Some(from), to).unwrap();
    assert_eq!(
        (x.allocations.as_str(), x.duration_ns.as_str()),
        ("2", "18014398509481986")
    );
    assert_eq!(total(&db, None, to).unwrap().allocations, "3");
    assert!(total(&db, Some("now"), to).is_err());
    assert!(total(&db, None, "today").is_err());
}
#[test]
fn failed_observations_cannot_fake_a_sum() {
    let db = crate::cases::database();
    let mut a = crate::cases::allocation(1);
    let at = "2027-01-02T00:00:00Z";
    for field in 0..5 {
        db.execute("DELETE FROM worker_allocations", []).unwrap();
        let mut row = a.clone();
        match field {
            0 => row.duration_ns = "1s".into(),
            1 => row.method_version = 2,
            2 => row.billable = true,
            3 => row.finished_at = "no-date".into(),
            _ => row.cpu_millicore_nanoseconds = "-1".into(),
        }
        crate::cases::insert(&db, &row);
        assert!(total(&db, None, at).is_err());
    }
    db.execute("DELETE FROM worker_allocations", []).unwrap();
    a.duration_ns = u128::MAX.to_string();
    crate::cases::insert(&db, &a);
    crate::cases::insert(&db, &crate::cases::allocation(2));
    assert!(total(&db, None, at).is_err());
}
#[test]
fn row_budget_refuses_large_partial_totals() {
    let db = crate::cases::database();
    db.execute_batch("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=100000) INSERT INTO worker_allocations SELECT i,'{}' FROM n").unwrap();
    assert!(matches!(
        usage(&db, None, "2027-01-01T00:00:00Z").unwrap(),
        SummarySectionV1::Unavailable {
            code: SummaryUnavailableV1::CapacityExceeded
        }
    ));
}
'''

CHECKS["guard_telemetry"]=r'''
#[test]
fn percentile_and_truncated_labels_preserve_units() {
    assert_eq!(latency_percentiles(&mut []), (None, None));
    let mut samples = [20000, 1000, 3000, 749, 402, 3100, 500, 700, 4000, 5000];
    assert_eq!(latency_percentiles(&mut samples), (Some(1.0), Some(20.0)));
    let mut ramp = (1..=100).rev().map(|x| x * 1000u64).collect::<Vec<_>>();
    assert_eq!(latency_percentiles(&mut ramp), (Some(50.0), Some(95.0)));
    assert_eq!(truncate_chars("é🚀", 2), "é");
    assert_eq!(truncate_chars("é🚀", 3), "é🚀");
    assert_eq!(friendly_actor_label("  "), "System");
    assert_eq!(friendly_actor_label(" user:Camille "), "Camille");
    assert_eq!(friendly_actor_label("worker"), "worker");
    assert_eq!(friendly_scope_label("  "), "Tenant scope");
    assert_eq!(friendly_scope_label(" A "), "A");
    assert_eq!(
        friendly_action_label("APPROVAL_REQUIRED", ""),
        "High-impact action approval"
    );
    assert_eq!(friendly_action_label("CUSTOM_CODE", ":unassigned"), "custom code");
    assert_eq!(friendly_action_label("  ", ""), "Action approval");
    assert_eq!(friendly_action_label("ITEM", "chat:question"), "Action chat");
    assert_eq!(friendly_action_label("ITEM", &"x".repeat(49)), "item");
    for (key, expected) in [
        ("mission", "Mission"),
        ("data_workspace", "Workspace"),
        ("agent", "Agent"),
        ("principal", "Principal"),
        ("session", "Session"),
        ("tenant", "Tenant"),
        ("other", "other"),
    ] {
        assert_eq!(
            friendly_subject_label(key, "kind:short"),
            format!("{expected} short")
        );
    }
    assert_eq!(
        friendly_subject_label("mission", &uid(1).to_string()),
        "Mission 00000000"
    );
    assert_eq!(
        friendly_subject_label("mission", &"a".repeat(37)),
        format!("Mission {}", "a".repeat(32))
    );
    assert_eq!(format_rfc3339_ms(0), "1970-01-01T00:00:00+00:00");
}
#[test]
fn coverage_floor_at_boundary_belongs_to_the_next_bucket() {
    let end = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();
    for (window, n, minutes) in [
        (TrendWindow::Hour, 12, 5),
        (TrendWindow::SixHours, 12, 30),
        (TrendWindow::Day, 24, 60),
        (TrendWindow::Week, 7, 1440),
    ] {
        assert_eq!(window_layout(window), (n, TimeDelta::minutes(minutes)));
        let v = buckets(window, end, None);
        assert_eq!(v.len(), n as usize);
        assert_eq!(v.last().unwrap().end_at, end);
        assert!(
            v.iter()
                .all(|b| matches!(b.observation, Observation::Complete(_)))
        );
        for i in 0..v.len() {
            let at = v[i].start_at;
            let with = buckets(window, end, Some(at));
            let before = buckets(window, end, Some(at - TimeDelta::milliseconds(1)));
            assert_eq!(
                with.iter()
                    .filter(|b| matches!(b.observation, Observation::Indeterminate(_)))
                    .count(),
                i + 1
            );
            assert_eq!(
                before
                    .iter()
                    .filter(|b| matches!(b.observation, Observation::Indeterminate(_)))
                    .count(),
                i
            );
        }
    }
}
'''

CHECKS["m321_suite"]=r'''
pub fn database() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE worker_allocations(attempt_id TEXT PRIMARY KEY,payload_json TEXT NOT NULL);
        CREATE TABLE events(seq INTEGER PRIMARY KEY,kind TEXT,id TEXT,hash TEXT,payload TEXT,received_at TEXT);").unwrap();
    c
}
pub fn allocation(n: u128) -> AllocationV1 {
    AllocationV1 {
        attempt_id: uid(n).to_string(),
        worker_id: uid(1000 + n).to_string(),
        terminal_observation_id: uid(2000 + n).to_string(),
        started_at: "2026-12-31T23:59:59Z".into(),
        finished_at: "2027-01-01T00:00:00Z".into(),
        duration_ns: "1000000000".into(),
        cpu_millicore_nanoseconds: "1000000000000".into(),
        memory_byte_nanoseconds: "536870912000000000".into(),
        method_version: 1,
        billable: false,
        source: AllocationSourceV1 {
            authority_id: format!("demo-broker-{n}"),
            runtime_kind: RuntimeKindV1::Docker,
            container_id: format!("demo-{n}"),
            spec_hash: "b".repeat(64),
            provenance: AllocationProvenanceV1::Observed,
        },
    }
}
pub fn insert(c: &Connection, x: &AllocationV1) {
    c.execute(
        "INSERT INTO worker_allocations VALUES (?1,?2)",
        params![x.attempt_id, serde_json::to_string(x).unwrap()],
    )
    .unwrap();
}
fn event(c: &Connection, n: u64, kind: &str, obj: Value) {
    c.execute(
        "INSERT INTO events VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            i64::try_from(n).unwrap(),
            kind,
            format!("event-{n}"),
            format!("row-{n}"),
            json!({"data":obj}).to_string(),
            "2027-01-01T00:00:00Z"
        ],
    )
    .unwrap();
}
fn pending_event(c: &Connection, n: u64, actor: &str) {
    event(
        c,
        n,
        M321_PERSONAL_EGRESS_REQUEST_KIND,
        json!({"request_id":format!("req_{n}"),"owner_principal_id":actor,"reason":"review item"}),
    );
}
#[test]
fn permissions_free_pagination_preserves_unique_attempts_and_page_boundary() {
    let c = database();
    for i in [3, 1, 2] {
        insert(&c, &allocation(i));
    }
    let first = page(&c, None, 2).unwrap();
    assert_eq!(first.page.items, vec![allocation(1), allocation(2)]);
    assert!(first.page.has_more);
    let next = page(&c, first.after.as_deref(), 2).unwrap();
    assert_eq!(next.page.items, vec![allocation(3)]);
    assert!(!next.page.has_more);
    let empty = page(&c, next.after.as_deref(), 2).unwrap();
    assert!(empty.page.items.is_empty());
    assert!(!empty.page.has_more);
    assert_eq!(empty.after, next.after);
    assert!(validate_usage_selection(None, 1).is_ok());
    assert!(validate_usage_selection(first.after.as_deref(), 100).is_ok());
    for bad in [0, 101, usize::MAX] {
        assert!(validate_usage_selection(None, bad).is_err());
    }
    assert!(validate_usage_selection(Some("incomplete"), 1).is_err());
    c.execute(
        "UPDATE worker_allocations SET attempt_id='-bad' WHERE attempt_id=?1",
        [uid(1).to_string()],
    )
    .unwrap();
    assert!(page(&c, None, 2).is_err());
}
#[test]
fn list_checks_explicit_filters_and_sorts_exact_decimal_integers() {
    let c = database();
    for n in 1..=4 {
        let mut row = allocation(n);
        row.duration_ns = (9007199254740991u128 + n).to_string();
        row.cpu_millicore_nanoseconds = (10 - n).to_string();
        row.memory_byte_nanoseconds = (n * 2).to_string();
        if n == 3 {
            row.source.runtime_kind = RuntimeKindV1::Podman;
        }
        insert(&c, &row);
    }
    let p = page(&c, None, 100).unwrap();
    for (field, asc) in [
        ("duration_ns", true),
        ("cpu_millicore_nanoseconds", false),
        ("memory_byte_nanoseconds", true),
    ] {
        for direction in ["asc", "desc"] {
            let query = Query {
                sort: Some(format!("{field}:{direction}")),
                ..Default::default()
            };
            let rows = list(query, p.clone()).unwrap().items;
            let first = if asc == (direction == "asc") { 1 } else { 4 };
            assert_eq!(rows[0].attempt_id, uid(first).to_string());
        }
    }
    for (field, n) in [
        ("DEMO-BROKER-2", 1),
        ("docker", 3),
        ("podman", 1),
        ("not-present", 0),
        (" ", 4),
    ] {
        let q = Query {
            ws: Some(field.into()),
            ..Default::default()
        };
        assert_eq!(list(q, p.clone()).unwrap().items.len(), n);
    }
    for value in [uid(2), uid(1002)] {
        let q = Query {
            trace: Some(value.to_string()),
            ..Default::default()
        };
        assert_eq!(
            list(q, p.clone()).unwrap().items[0].worker_id,
            uid(1002).to_string()
        );
        let q = Query {
            ws: Some(value.to_string()),
            ..Default::default()
        };
        assert_eq!(list(q, p.clone()).unwrap().items.len(), 1);
    }
    for q in [
        Query {
            period: Some("2h".into()),
            ..Default::default()
        },
        Query {
            sort: Some("unknown:asc".into()),
            ..Default::default()
        },
        Query {
            from_ts: Some("not-time".into()),
            ..Default::default()
        },
        Query {
            to_ts: Some("not-time".into()),
            ..Default::default()
        },
        Query {
            ws: Some("a".repeat(129)),
            ..Default::default()
        },
        Query {
            trace: Some("a\nb".into()),
            ..Default::default()
        },
    ] {
        assert!(list(q, p.clone()).is_err());
    }
}
#[test]
fn usage_sort_is_documented_as_local_to_the_visible_page() {
    let c = database();
    for (n, duration) in [(1, "3"), (2, "2"), (3, "100")] {
        let mut row = allocation(n);
        row.duration_ns = duration.into();
        insert(&c, &row);
    }
    let q = || Query {
        sort: Some("duration_ns:desc".into()),
        ..Default::default()
    };
    let p = page(&c, None, 2).unwrap();
    let p2 = page(&c, p.after.as_deref(), 2).unwrap();
    let whole = list(q(), page(&c, None, 3).unwrap()).unwrap().items;
    assert_eq!(whole[0].duration_ns, "100");
    let mut both = list(q(), p).unwrap().items;
    both.extend(list(q(), p2).unwrap().items);
    assert_eq!(
        both.iter().map(|x| x.duration_ns.clone()).collect::<Vec<_>>(),
        ["3", "2", "100"]
    );
}
#[test]
fn r002_summary_and_custom_usage_must_align_at_midnight() {
    let c = database();
    insert(&c, &allocation(1));
    let from = "2027-01-01T00:00:00Z";
    let to = "2027-01-01T23:59:59Z";
    let p = page(&c, None, 100).unwrap();
    let summary = crate::summary::total(&c, Some(from), to).unwrap();
    assert_eq!(summary.allocations, "1");
    let q = Query {
        period: Some("custom".into()),
        from_ts: Some(from.into()),
        to_ts: Some(to.into()),
        ..Default::default()
    };
    let items = list(q, p.clone()).unwrap().items;
    let exported = export(
        serde_json::from_value(json!({"period":"custom","from_ts":from,"to_ts":to})).unwrap(),
        p,
    )
    .unwrap();
    assert_eq!((items.len(), exported["requests_total"].as_u64()), (1, Some(1)));
}
#[test]
fn custom_range_keeps_both_endpoints_and_normalizes_offsets() {
    let c = database();
    for (n, started) in [
        "2026-12-31T22:59:59Z",
        "2027-01-01T00:00:00+01:00",
        "2027-01-01T00:00:00Z",
        "2027-01-01T00:00:01Z",
    ]
    .iter()
    .enumerate()
    {
        let mut row = allocation(n as u128 + 1);
        row.started_at = started.to_string();
        row.finished_at = started.to_string();
        insert(&c, &row);
    }
    let p = page(&c, None, 100).unwrap();
    for (from, to, count) in [
        (Some("2026-12-31T23:00:00Z"), Some("2027-01-01T00:00:00Z"), 2),
        (Some("2026-12-31T23:00:00Z"), None, 3),
        (None, Some("2027-01-01T00:00:00Z"), 3),
        (None, None, 4),
    ] {
        let q = Query {
            from_ts: from.map(str::to_owned),
            to_ts: to.map(str::to_owned),
            ..Default::default()
        };
        assert_eq!(list(q, p.clone()).unwrap().items.len(), count);
        let q = serde_json::from_value(json!({"from_ts":from,"to_ts":to})).unwrap();
        assert_eq!(export(q, p.clone()).unwrap()["requests_total"], count);
    }
}
#[test]
fn distinct_filter_and_csv_serialization_preserve_matching_row() {
    let db = database();
    for n in 1..=3 {
        insert(&db, &allocation(n));
    }
    let p = page(&db, None, 100).unwrap();
    for term in [
        uid(2).to_string(),
        uid(1002).to_string(),
        "demo-broker-2".into(),
        "docker".into(),
    ] {
        for trace in [uid(2), uid(1002)] {
            let q =
                serde_json::from_value(json!({"ws":term,"trace":trace,"period":"30d","format":"csv"}))
                    .unwrap();
            let text = export(q, p.clone()).unwrap();
            let csv = text.as_str().unwrap();
            assert_eq!(csv.lines().count(), 2);
            assert!(csv.contains(&uid(2).to_string()));
            assert!(!csv.contains(&uid(1).to_string()));
        }
    }
    assert_eq!(
        csv_escape_cell("Pièce \"3\", jour 2"),
        "\"Pièce \"\"3\"\", jour 2\""
    );
    assert_eq!(csv_escape_cell("é\nx"), "\"é\nx\"");
    assert_eq!(csv_escape_cell("-12"), "'-12");
    for q in [json!({"from_ts":"no"}), json!({"to_ts":"no"})] {
        assert!(export(serde_json::from_value(q).unwrap(), p.clone()).is_err())
    }
}
#[test]
fn r003_overlong_filter_must_not_silently_widen_the_export() {
    let c = database();
    insert(&c, &allocation(1));
    insert(&c, &allocation(2));
    let p = page(&c, None, 100).unwrap();
    let label = "é".repeat(65);
    let list_query = Query {
        ws: Some(label.clone()),
        ..Default::default()
    };
    assert!(list(list_query, p.clone()).is_err());
    let q = serde_json::from_value(json!({"ws":label})).unwrap();
    let result = export(q, p);
    assert!(
        result.is_err(),
        "Rejected list filter widened the export to {} rows",
        result.unwrap()["requests_total"]
    );
}
#[test]
fn r004_unsupported_period_is_not_a_valid_monthly_export() {
    let c = database();
    insert(&c, &allocation(1));
    let p = page(&c, None, 100).unwrap();
    let list_query = Query {
        period: Some("1d".into()),
        ..Default::default()
    };
    assert!(list(list_query, p.clone()).is_err());
    let result = export(serde_json::from_value(json!({"period":"1d"})).unwrap(), p);
    assert!(result.is_err(), "Unexpected period {}", result.unwrap()["period"]);
}
#[test]
fn r005_custom_range_with_reversed_bounds_is_not_a_successful_empty_report() {
    let c = database();
    insert(&c, &allocation(1));
    let p = page(&c, None, 100).unwrap();
    let from = "2027-01-02T00:00:00Z";
    let to = "2027-01-01T00:00:00Z";
    let q = Query {
        period: Some("custom".into()),
        from_ts: Some(from.into()),
        to_ts: Some(to.into()),
        ..Default::default()
    };
    let a = list(q, p.clone());
    let b = export(
        serde_json::from_value(json!({"period":"custom","from_ts":from,"to_ts":to})).unwrap(),
        p,
    );
    assert_eq!((a.is_err(), b.is_err()), (true, true));
}
#[test]
fn pending_events_preserve_owner_fields_and_resolution_order() {
    let c = database();
    pending_event(&c, 1, "p1");
    pending_event(&c, 2, "p2");
    pending_event(&c, 3, "p1");
    pending_event(&c, 4, "p1");
    event(
        &c,
        5,
        M321_BATCH_APPROVAL_KIND,
        json!({"decision":"approve","succeeded":[{"id":"req_1"}],"failed":[{"id":"req_3"}]}),
    );
    event(
        &c,
        6,
        M321_BATCH_APPROVAL_KIND,
        json!({"decision":"reject","succeeded":[{"id":"req_4"}]}),
    );
    event(
        &c,
        7,
        M321_EGRESS_TEMP_GRANT_KIND,
        json!({"request_id":"req_2","decision":"deny"}),
    );
    let resolved = load_resolved_request_ids(&c).unwrap();
    assert_eq!(resolved["req_1"].0, "approved");
    assert_eq!(resolved["req_2"].0, "denied");
    assert_eq!(resolved["req_4"].0, "denied");
    let waiting = pending(&c, Some("p1")).unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].request_id, "req_3");
    assert_eq!(waiting[0].created_at, "2027-01-01T00:00:00Z");
    assert_eq!(pending(&c, None).unwrap().len(), 1);
    assert!(pending(&c, Some("p2")).unwrap().is_empty());
}
#[test]
fn r006_latest_two_hundred_other_requests_must_not_hide_the_owners_only_pending_item() {
    let c = database();
    pending_event(&c, 1, "local");
    for n in 2..=200 {
        pending_event(&c, n, "other");
    }
    assert_eq!(pending(&c, Some("local")).unwrap().len(), 1);
    pending_event(&c, 201, "other");
    assert_eq!(pending(&c, Some("local")).unwrap().len(), 1);
}
#[test]
fn r007_recent_resolved_requests_must_not_hide_the_oldest_unresolved_one() {
    let c = database();
    pending_event(&c, 1, "local");
    for n in 2..=201 {
        pending_event(&c, 2 * n, "local");
        event(
            &c,
            2 * n + 1,
            M321_EGRESS_TEMP_GRANT_KIND,
            json!({"request_id":format!("req_{}",n*2),"decision":"deny"}),
        );
    }
    assert_eq!(load_resolved_request_ids(&c).unwrap().len(), 200);
    assert_eq!(pending(&c, None).unwrap().len(), 1);
}
#[test]
fn receipts_choose_the_exact_key_before_the_latest_same_slug() {
    let c = database();
    for n in 1..=3 {
        event(
            &c,
            n,
            M321_SUITE_PROVISION_WORKSPACE_KIND,
            json!({
                "receipt_id":format!("doc-{n}"),"idempotency_key":format!("replay-{n}"),"slug":"atelier",
                "display_name":"Atelier","idp_group":"g","security_profile":"demo","apps":[],"results":[],
                "audited_at":"2027-01-01","audit_event_id":"","audit_hash":""
            }),
        );
    }
    let first = find_receipt(&c, "replay-1", "atelier").unwrap().unwrap();
    assert_eq!(first.receipt_id, "doc-1");
    assert_eq!(first.audit_event_id, "event-1");
    assert_eq!(first.audit_hash, "row-1");
    assert_eq!(
        find_receipt(&c, "new", "atelier").unwrap().unwrap().receipt_id,
        "doc-3"
    );
    assert!(find_receipt(&c, "none", "other").unwrap().is_none());
}
#[test]
fn batch_decisions_and_expiry_have_exact_bounds() {
    for (input, decision) in [("approve", "approve"), (" deny ", "deny"), ("reject", "deny")] {
        for ttl in [None, Some(1), Some(1440)] {
            let q=serde_json::from_value(json!({"ids":[" b ","a","b"],"decision":input,"ttl_minutes":ttl,"reason":"ok","batch_id":uid(23)})).unwrap();
            let (ids, batch_id, kind) = batch(q).unwrap();
            assert_eq!(ids, ["b", "a"]);
            assert_eq!(kind, decision);
            assert_eq!(batch_id, uid(23).to_string());
        }
    }
    let build = |ids: Vec<&str>, decision: &str, ttl: u32, batch_id: Option<&str>| {
        batch(serde_json::from_value(json!({"ids":ids,"decision":decision,"reason":"ok","ttl_minutes":ttl,"batch_id":batch_id})).unwrap())
    };
    assert!(build(vec!["id"; 50], "deny", 10, None).is_ok());
    for ids in [
        vec![],
        vec!["id"; 51],
        vec!["  "],
        vec!["a\nb"],
        vec![&"z".repeat(257)],
    ] {
        assert!(build(ids, "deny", 10, None).is_err());
    }
    assert!(build(vec!["id"], "invalid", 10, None).is_err());
    assert!(build(vec!["id"], "deny", 0, None).is_err());
    assert!(build(vec!["id"], "deny", 1441, None).is_err());
    assert!(build(vec!["id"], "deny", 8, Some("incomplete")).is_err());
    assert!(build(vec!["id"], "deny", 8, Some(&uid(0).to_string())).is_err());
    let t = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();
    assert_eq!(compute_priority(None, t), "normal");
    assert_eq!(compute_priority(Some("unknown"), t), "normal");
    assert_eq!(compute_priority(Some("2027-01-01T01:30:00+01:00"), t), "high");
    assert_eq!(compute_priority(Some("2027-01-01T00:30:00.001Z"), t), "normal");
}
'''

RUST+=r'''
mod protocol {
    use super::*;
    use aifm::model::*;
    fn assignment() -> MissionAssignmentV1 {
        MissionAssignmentV1 {
            mission_id: uid(1),
            tenant_id: uid(2),
            project_id: uid(3),
            run_id: uid(4),
            attempt_id: uid(5),
            generation: 1,
            workflow: "archive-1".into(),
            revision: 2,
            installation_id: uid(6),
            policy_digest: dig(),
            image_digest: dig(),
            expires_at: 1800000000,
            data_workspace_id: Some(uid(7)),
            data_workspace_slug: Some("data01".into()),
        }
    }
    #[test]
    fn canonical_labels_and_identity_pairs() {
        for raw in ["", "  ", "/", "---", "a\nb", &"x".repeat(257)] {
            assert_eq!(normalize_data_workspace_slug(raw), None);
        }
        for (raw, expected) in [
            ("/demo/name/Équipe Nord/", "quipe-nord"),
            ("Projet /  9 février! ", "9-f-vrier"),
            ("  R&D Alpha  ", "r-d-alpha"),
            ("a--b", "a-b"),
        ] {
            let out = normalize_data_workspace_slug(raw).unwrap();
            assert_eq!(out, expected);
            assert!(valid_data_workspace_slug(&out));
            assert_eq!(normalize_data_workspace_slug(&out).unwrap(), out);
        }
        assert_eq!(
            normalize_data_workspace_slug(&"a".repeat(200)),
            Some("a".repeat(63))
        );
        assert_eq!(
            normalize_data_workspace_slug(&format!("{} b", "a".repeat(62))),
            Some("a".repeat(62))
        );
        for raw in ["", "A", "é", "-a", &"a".repeat(64), "a#"] {
            assert!(!valid_data_workspace_slug(raw));
        }
        for raw in ["a", "1", "a-1", &"a".repeat(63)] {
            assert!(valid_data_workspace_slug(raw));
        }
        for (id, slug, required, ok) in [
            (None, None, false, true),
            (None, None, true, false),
            (Some(uid(0)), None, false, false),
            (None, Some("demo"), false, false),
            (Some(uid(3)), Some(" "), false, false),
            (Some(uid(3)), None, true, true),
            (Some(uid(4)), Some("4dem"), true, true),
        ] {
            assert_eq!(validate_optional_data_workspace(id, slug, required).is_ok(), ok);
        }
        for s in ["a", "1", "a.1_test-2", &"w".repeat(128)] {
            assert!(valid_name(s));
        }
        for s in ["", "A", "a b", "a$", &"n".repeat(129)] {
            assert!(!valid_name(s));
        }
        for s in ["", " ", "a\nb", "1234"] {
            assert!(!valid_nonempty_text(s, 3));
        }
        for s in ["1", "é", "abc"] {
            assert!(valid_nonempty_text(s, 3));
        }
    }
    #[test]
    fn assignment_all_identifiers_bounds_and_optional_fields() {
        let a = assignment();
        a.validate().unwrap();
        for field in [
            "mission_id",
            "tenant_id",
            "project_id",
            "run_id",
            "attempt_id",
            "installation_id",
            "data_workspace_id",
        ] {
            let mut j = json!(a);
            j[field] = json!(uid(0));
            assert!(
                serde_json::from_value::<MissionAssignmentV1>(j)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{field}"
            );
        }
        for field in ["generation", "revision", "expires_at"] {
            let mut j = json!(a);
            j[field] = json!(0);
            assert!(
                serde_json::from_value::<MissionAssignmentV1>(j)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{field}"
            );
        }
        for field in ["workflow", "policy_digest", "image_digest", "data_workspace_slug"] {
            let mut j = json!(a);
            j[field] = json!("");
            assert!(
                serde_json::from_value::<MissionAssignmentV1>(j)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{field}"
            );
        }
        let mut edge = a;
        edge.revision = i64::MAX as u64;
        edge.generation = edge.revision;
        edge.validate().unwrap();
        edge.revision += 1;
        assert!(edge.validate().is_err());
    }
    #[test]
    fn four_wire_envelopes_keep_distinct_attempts_and_decimal_bounds() {
        let operation = MissionOperationRequestV1 {
            schema_version: MISSION_OPERATION_REQUEST_V1.into(),
            operation_id: uid(20),
            mission: assignment(),
            workflow_digest: dig(),
            expected_policy_generation: 2,
            profile: "local".into(),
            source_commit: "b".repeat(40),
        };
        operation.validate().unwrap();
        for field in [
            "schema_version",
            "operation_id",
            "workflow_digest",
            "expected_policy_generation",
            "profile",
            "source_commit",
        ] {
            let mut j = json!(operation);
            j[field] = match field {
                "operation_id" => json!(uid(0)),
                "expected_policy_generation" => json!(0),
                _ => json!(""),
            };
            assert!(
                serde_json::from_value::<MissionOperationRequestV1>(j)
                    .unwrap()
                    .validate()
                    .is_err(),
                "{field}"
            );
        }
        for v in ["", "bad", &"z".repeat(40)] {
            assert!(!valid_git_commit_sha(v));
        }
        assert!(valid_git_commit_sha(&"0".repeat(40)));
        let wrong = format!("sha256:{}", "g".repeat(64));
        for v in ["bad", "sha256:1", &wrong] {
            assert!(!valid_sha256_prefixed(v));
        }
        assert!(valid_sha256_prefixed(&format!("sha256:{}", "1".repeat(64))));
        let cancel = MissionMutationRequestV1 {
            schema_version: MISSION_CANCEL_REQUEST_V1.into(),
            request_id: uid(40),
            expected_generation: 2,
            job_uid: Some(uid(14).to_string()),
            pod_uid: Some(uid(16).to_string()),
            reason: Some("reset".into()),
            data_workspace_id: Some(uid(5)),
        };
        let suspend = MissionSuspendForApprovalRequestV1 {
            schema_version: MISSION_SUSPEND_FOR_APPROVAL_REQUEST_V1.into(),
            request_id: uid(40),
            expected_generation: 2,
            job_uid: cancel.job_uid.clone(),
            pod_uid: cancel.pod_uid.clone(),
            approval_request_id: "approval-1".into(),
            approval_digest: dig(),
            checkpoint_sha256: dig(),
            checkpoint_generation: 1,
            approval_expires_at: Some(1800000000),
            reason: Some("waiting".into()),
            data_workspace_id: Some(uid(5)),
        };
        cancel.validate(MISSION_CANCEL_REQUEST_V1, uid(20)).unwrap();
        suspend.validate(uid(20)).unwrap();
        for (field, val) in [
            ("schema_version", json!("")),
            ("request_id", json!(uid(40))),
            ("request_id", json!(uid(0))),
            ("expected_generation", json!(0)),
            ("job_uid", json!(uid(0))),
            ("pod_uid", json!("bad")),
            ("pod_uid", json!(uid(14).simple().to_string())),
            ("reason", json!(" ")),
            ("data_workspace_id", json!(uid(0))),
        ] {
            let mut j = json!(cancel);
            j[field] = val.clone();
            if field != "request_id" {
                j["request_id"] = json!(uid(2));
            }
            assert!(
                serde_json::from_value::<MissionMutationRequestV1>(j)
                    .unwrap()
                    .validate(MISSION_CANCEL_REQUEST_V1, uid(40))
                    .is_err()
            );
            let mut j = json!(suspend);
            j[field] = val;
            if field != "request_id" {
                j["request_id"] = json!(uid(2));
            }
            assert!(
                serde_json::from_value::<MissionSuspendForApprovalRequestV1>(j)
                    .unwrap()
                    .validate(uid(40))
                    .is_err(),
                "{field}"
            );
        }
        for field in [
            "approval_request_id",
            "approval_digest",
            "checkpoint_sha256",
            "checkpoint_generation",
            "approval_expires_at",
        ] {
            let mut j = json!(suspend);
            j[field] = if field == "approval_expires_at" || field == "checkpoint_generation" {
                json!(0)
            } else {
                json!("")
            };
            assert!(
                serde_json::from_value::<MissionSuspendForApprovalRequestV1>(j)
                    .unwrap()
                    .validate(uid(20))
                    .is_err(),
                "{field}"
            );
        }
        let no_details = MissionSuspendForApprovalRequestV1 {
            job_uid: None,
            pod_uid: None,
            reason: None,
            data_workspace_id: None,
            approval_expires_at: None,
            ..suspend
        };
        no_details.validate(uid(20)).unwrap();
        let no_details = MissionMutationRequestV1 {
            job_uid: None,
            pod_uid: None,
            reason: None,
            data_workspace_id: None,
            ..cancel
        };
        no_details.validate(MISSION_CANCEL_REQUEST_V1, uid(20)).unwrap();
        let resume = resume_request();
        resume.validate(uid(20)).unwrap();
        for (field, val) in [
            ("schema_version", json!("")),
            ("resume_operation_id", json!(uid(20))),
            ("resume_operation_id", json!(uid(0))),
            ("resume_attempt_id", json!(uid(0))),
            ("expected_generation", json!(0)),
            ("expected_policy_generation", json!(0)),
            ("policy_digest", json!("")),
            ("approval_request_id", json!("")),
            ("approval_digest", json!("")),
            ("approval_id", json!("")),
            ("approver_id", json!("")),
            ("approved_at", json!(0)),
            ("expires_at", json!(0)),
            ("checkpoint_sha256", json!("")),
            ("checkpoint_generation", json!(0)),
            ("data_workspace_id", json!(uid(0))),
        ] {
            let mut j = json!(resume);
            j[field] = val;
            assert!(
                serde_json::from_value::<MissionResumeRequestV1>(j)
                    .unwrap()
                    .validate(uid(20))
                    .is_err(),
                "{field}"
            );
        }
    }
    fn resume_request() -> MissionResumeRequestV1 {
        MissionResumeRequestV1 {
            schema_version: MISSION_RESUME_REQUEST_V1.into(),
            resume_operation_id: uid(41),
            resume_attempt_id: uid(42),
            expected_generation: 3,
            expected_policy_generation: 2,
            policy_digest: dig(),
            approval_request_id: "approval-1".into(),
            approval_digest: dig(),
            approval_id: "ok-1".into(),
            approver_id: "reviewer".into(),
            approved_at: 1800000000,
            checkpoint_sha256: dig(),
            checkpoint_generation: 1,
            expires_at: 1800000001,
            data_workspace_id: Some(uid(7)),
        }
    }
    #[test]
    fn r008_resume_cannot_have_expired_before_approval() {
        let mut resume = resume_request();
        resume.validate(uid(20)).unwrap();
        resume.expires_at = resume.approved_at - 1;
        assert!(
            resume.validate(uid(20)).is_err(),
            "approved_at={} > expires_at={} admitted by the wire validator",
            resume.approved_at,
            resume.expires_at
        );
    }
    #[test]
    fn set_boundaries_on_policy_revision_and_activation_payloads() {
        let valid = PutPolicyRevisionRequestV1 {
            schema_version: POLICY_REVISION_REQUEST_V1.into(),
            operation_id: uid(9),
            administrator_id: uid(1),
            revision: 1,
            content_base64: "A".repeat(512 * 1024),
            content_sha256: dig(),
            profile: "p1".into(),
        };
        valid.validate(1).unwrap();
        let activation = PolicyActivationRequestV1 {
            schema_version: POLICY_ACTIVATION_REQUEST_V1.into(),
            operation_id: uid(9),
            administrator_id: uid(1),
            revision: 1,
            content_sha256: dig(),
            expected_generation: 2,
        };
        activation.validate().unwrap();
        for (field, value) in [
            ("schema_version", json!("")),
            ("operation_id", json!(uid(0))),
            ("administrator_id", json!(uid(0))),
            ("revision", json!(0)),
            ("content_sha256", json!("bad")),
        ] {
            let mut j = json!(valid);
            j[field] = value.clone();
            assert!(
                serde_json::from_value::<PutPolicyRevisionRequestV1>(j)
                    .unwrap()
                    .validate(1)
                    .is_err()
            );
            let mut j = json!(activation);
            j[field] = value;
            assert!(
                serde_json::from_value::<PolicyActivationRequestV1>(j)
                    .unwrap()
                    .validate()
                    .is_err()
            );
        }
        assert!(valid.validate(2).is_err());
        assert!(
            PutPolicyRevisionRequestV1 {
                content_base64: String::new(),
                ..valid.clone()
            }
            .validate(1)
            .is_err()
        );
        assert!(
            PutPolicyRevisionRequestV1 {
                content_base64: "A".repeat(512 * 1024 + 1),
                ..valid.clone()
            }
            .validate(1)
            .is_err()
        );
        assert!(
            PutPolicyRevisionRequestV1 {
                profile: String::new(),
                ..valid
            }
            .validate(1)
            .is_err()
        );
        assert!(
            PolicyActivationRequestV1 {
                expected_generation: 0,
                ..activation
            }
            .validate()
            .is_err()
        );
    }
    #[test]
    fn mission_states_and_retryable_errors_round_trip() {
        for name in [
            "accepted",
            "pod_observed",
            "suspended_for_approval",
            "refused",
            "failed",
            "cancelled",
            "removed",
        ] {
            let op = MissionOperationStateV1::from_db(name).unwrap();
            assert_eq!(op.as_str(), name);
            assert_eq!(json!(op), name);
        }
        assert!(MissionOperationStateV1::from_db("missing").is_none());
        use AifmErrorCodeV1::*;
        for (code, status, again) in [
            (InvalidRequest, 400, false),
            (NotFound, 404, false),
            (Conflict, 409, false),
            (RequestTimeout, 408, true),
            (PayloadTooLarge, 413, false),
            (QuotaExceeded, 429, true),
            (TooManyRequests, 429, true),
            (PolicyDivergent, 503, true),
            (ServiceUnavailable, 503, true),
        ] {
            let env = AifmErrorEnvelopeV1::new(code, uid(27));
            assert_eq!(env.code.status_code().as_u16(), status);
            assert_eq!(env.retryable, again);
            assert_eq!(env.correlation_id, uid(27));
            assert!(!env.message.is_empty());
        }
    }
}

mod workspaces {
    use super::*;
    use crate::workspace::*;
    #[test]
    fn states_and_runtimes_are_consistent() {
        for code in ["PROVISIONING", "RUNNING", "PAUSED", "STOPPED", "KILLED", "ERROR"] {
            let v = PersistentWorkspaceStateV1::parse(code).unwrap();
            assert_eq!(v.as_str(), code);
            assert_eq!(json!(v), code);
            assert_eq!(v.can_start(), !["RUNNING", "KILLED"].contains(&code));
        }
        assert!(PersistentWorkspaceStateV1::parse("MISSING").is_none());
        for code in ["docker", "kubernetes"] {
            let v = PersistentWorkspaceRuntimeKindV1::parse(code).unwrap();
            assert_eq!(v.as_str(), code);
            assert_eq!(json!(v), code);
        }
        assert!(PersistentWorkspaceRuntimeKindV1::parse("custom").is_none());
    }
    #[test]
    fn resources_match_the_announced_size_at_each_edge() {
        let valid: PersistentWorkspaceResourcesV1 = serde_json::from_str("{}").unwrap();
        assert_eq!(valid, PersistentWorkspaceResourcesV1::default());
        assert_eq!(valid.storage_mib_effective(), 10240);
        assert_eq!(valid.storage_quantity(), "10Gi");
        for (field, min, max) in [
            ("cpu_millicores", 100, 16000),
            ("memory_mib", 128, 16384),
            ("storage_gib", 1, 100),
            ("storage_mib", 256, 102400),
            ("pids_limit", 32, 1024),
        ] {
            for v in [min - 1, min, max, max + 1] {
                let mut j = json!(valid);
                j[field] = json!(v);
                let r: PersistentWorkspaceResourcesV1 = serde_json::from_value(j).unwrap();
                assert_eq!(r.validate().is_ok(), (min..=max).contains(&v), "{field} at {v}");
                if field == "storage_mib" {
                    assert_eq!(r.storage_mib_effective(), v as u64);
                    assert_eq!(r.storage_quantity(), format!("{v}Mi"));
                }
            }
        }
        assert!(is_valid_workspace_pvc_access_mode("ReadWriteOncePod"));
        assert!(is_valid_workspace_pvc_access_mode("ReadWriteOnce"));
        assert!(!is_valid_workspace_pvc_access_mode("other"));
    }
    #[test]
    fn workspace_labels_and_uris() {
        for s in ["z", "Équipe", "🗂", "  démo  ", &"é".repeat(64)] {
            EnsurePersonalWorkspaceRequestV1 {
                label: Some(s.into()),
            }
            .validate()
            .unwrap();
        }
        for s in ["", "    ", "a\nb", &"é".repeat(65)] {
            assert!(
                EnsurePersonalWorkspaceRequestV1 {
                    label: Some(s.into())
                }
                .validate()
                .is_err()
            );
        }
        assert!(EnsurePersonalWorkspaceRequestV1::default().validate().is_ok());
        assert!(validate_principal_id("demo").is_ok());
        for s in ["", &"x".repeat(257), "zz zz", "z\nz"] {
            assert!(validate_principal_id(s).is_err());
        }
        let (checkpoint, path) = workspace_checkpoint_target(uid(12), 1800000000);
        assert_eq!(
            path,
            workspace_checkpoint_archive(uid(12), 1800000000, checkpoint)
        );
        assert_ne!(workspace_checkpoint_target(uid(12), 1800000000).1, path);
        assert_eq!(
            derive_ui_proxy_origin("https://ws-ai-guard.demo.example", uid(3)),
            "https://ws-ai-guard.demo.example"
        );
        assert_eq!(
            derive_ui_proxy_origin("https://{workspace}.ws-ai-guard.demo.example", uid(3)),
            format!("https://w-{}.ws-ai-guard.demo.example", uid(3).simple())
        );
    }
    #[test]
    fn aifm_default_relay_and_lanes() {
        for host in ["ws-ai-guard.", "ai-guard.", "ws-ai-guard-", "ai-guard-"] {
            let src = format!("https://{host}airgap.demo.ovpt.ai:8443");
            let expected = format!(
                "https://aifm{}airgap.demo.ovpt.ai:8443",
                host.chars().last().unwrap()
            );
            assert_eq!(derive_aifm_public_url_from_ui_proxy_origin(&src), Some(expected));
        }
        for u in [
            "",
            "xx",
            "https://unrelated.example",
            "http://ws-ai-guard.example",
        ] {
            assert_eq!(derive_dashboard_return_url_from_ui_proxy_origin(u), None);
            assert_eq!(derive_aifm_public_url_from_ui_proxy_origin(u), None);
        }
        let local = "https://ws-ai-guard-airgap.qa.k8s.home.arpa:8443";
        let public = "https://ws-ai-guard.airgap.demo.ovpt.ai";
        assert_eq!(
            resolve_worker_return_url(None, Some(local)),
            Some("https://ai-guard-airgap.qa.k8s.home.arpa:8443/workspaces".into())
        );
        assert_eq!(
            resolve_worker_return_url(Some(local), Some(public)),
            Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces".into())
        );
        let target = Some("https://aifm.airgap.demo.ovpt.ai".into());
        for custom in [
            None,
            Some(""),
            Some("https://aifm.cloud.demo.ovpt.ai"),
            Some("https://aifm.qa.k8s.home.arpa"),
        ] {
            assert_eq!(resolve_worker_aifm_public_url(custom, Some(public)), target);
        }
        assert_eq!(
            resolve_worker_aifm_public_url(Some("https://aifm.airgap.demo.ovpt.ai/skills"), None),
            target
        );
        assert_eq!(
            resolve_worker_aifm_public_url(
                None,
                Some("https://{workspace}.ws-ai-guard.airgap.demo.ovpt.ai")
            ),
            target
        );
        for bad in [
            "",
            "text",
            "http://aifm.local",
            "https://aifm.local/docs",
            "https://aifm.local?q=a",
            "https://aifm.local#home",
            "https://ai-guard.demo.ovpt.ai",
            "https://ai-guard-qa.demo",
            "https://ws-ai-guard.example",
            "https://ws-ai-guard-qa.example",
        ] {
            assert!(sanitize_aifm_public_url(bad).is_none());
        }
        assert_eq!(
            sanitize_aifm_public_url("https://aifm.demo:8080/skills/"),
            Some("https://aifm.demo:8080".into())
        );
        for invalid in ["", "http://demo.example"] {
            assert_eq!(
                derive_aifm_internal_urls(invalid),
                (DEFAULT_AIFM_SKILLS_URL.into(), DEFAULT_MODELS_CATALOG_URL.into())
            );
        }
        let (skills, models) = derive_aifm_internal_urls("https://engine.airgap:5000/path");
        assert!(skills.starts_with("https://engine.airgap:5000/"));
        assert!(models.starts_with("https://engine.airgap:5000/"));
    }
    #[test]
    fn r009_workspace_return_must_stay_on_the_active_edition() {
        assert_eq!(
            resolve_worker_return_url(
                Some("https://ai-guard.cloud.demo.ovpt.ai/workspaces"),
                Some("https://ws-ai-guard.airgap.demo.ovpt.ai")
            ),
            Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces".into())
        );
    }
    #[test]
    fn r010_template_origin_must_also_produce_a_dashboard_link() {
        assert_eq!(
            resolve_worker_return_url(None, Some("https://{workspace}.ws-ai-guard.airgap.demo.ovpt.ai")),
            Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces".into())
        );
    }
    #[test]
    fn r011_mission_return_must_preserve_the_lan() {
        assert_eq!(
            resolve_worker_aifm_public_url(
                Some("https://aifm.cloud.demo.ovpt.ai"),
                Some("https://ws-ai-guard.qa.k8s.home.arpa")
            ),
            Some("https://aifm.qa.k8s.home.arpa".into())
        );
    }
    #[test]
    fn r012_two_workspace_ids_with_same_first_eight_digits_need_distinct_volume_names() {
        let a = Uuid::parse_str("12345678-1000-4000-8000-000000000001").unwrap();
        let b = Uuid::parse_str("12345678-2000-4000-8000-000000000002").unwrap();
        assert_ne!(workspace_workload_name(a), workspace_workload_name(b));
        assert_ne!(workspace_volume_name(uid(1), a), workspace_volume_name(uid(1), b));
    }
}
'''

RUST+=r'''
mod pool {
    use super::*;
    use crate::runtime::kubernetes::RuntimeClassObservation;
    use aifm::pool::*;
    fn config() -> WarmPoolConfigV1 {
        WarmPoolConfigV1 {
            enabled: true,
            max_virgin_pods: 4,
            virgin_pod_ttl_ms: 1000,
            target_admission_latency_ms: 100,
            ..Default::default()
        }
    }
    fn resources() -> PodResourceAllocationV1 {
        PodResourceAllocationV1 {
            cpu_millicores: 500,
            memory_mib: 512,
        }
    }
    fn binding(n: u128) -> AttemptBindingV1 {
        AttemptBindingV1 {
            tenant_id: uid(1),
            mission_id: uid(10),
            attempt_id: uid(n + 100),
            generation: 1,
            mission_kind: CloudMissionKindV1::WorkflowRun,
            data_workspace_id: Some(uid(20)),
        }
    }
    fn pod(n: u128) -> PodUidV1 {
        PodUidV1::new(uid(1000 + n)).unwrap()
    }
    fn candidate(n: u128) -> VirginPodCandidateV1 {
        VirginPodCandidateV1 {
            pod_uid: pod(n),
            pod_name: format!("demo-{n}"),
            namespace: "codex-m338-local".into(),
            image_ref: format!("demo/worker@{}", dig()),
            runtime_class_name: "gvisor".into(),
            runtime_class_handler: "runsc".into(),
            runtime_class_deleting: false,
            read_only_root_filesystem: true,
            allow_privilege_escalation: false,
            run_as_non_root: true,
            network_mode: VirginNetworkModeV1::None,
            mounted_volumes: vec![],
            env_vars: BTreeMap::new(),
            secret_refs: vec![],
            labels: BTreeMap::new(),
            annotations: BTreeMap::new(),
            resources: resources(),
        }
    }
    fn cold(
        p: &WarmPoolManager,
        n: u128,
        b: AttemptBindingV1,
        when: i64,
    ) -> Result<PodClaimReceiptV1, WarmPoolError> {
        p.register_cold_pod_binding(
            pod(n),
            format!("demo-{n}"),
            "codex-m338-local".into(),
            Some(&RuntimeClassObservation {
                name: "gvisor".into(),
                handler: "runsc".into(),
            }),
            resources(),
            b,
            when,
        )
    }
    fn latency(p: &WarmPoolManager, id: &PodUidV1) -> u64 {
        match p.pod_state(id).unwrap().unwrap() {
            WarmPodStateV1::Bound {
                admission_latency_ms, ..
            } => admission_latency_ms,
            _ => panic!("expected active binding"),
        }
    }
    #[test]
    fn config_bounds_and_enabled_switch() {
        let mut cfg = config();
        for (field, min, max) in [
            ("max_virgin_pods", 1, 256),
            ("virgin_pod_ttl_ms", 1000, 3600000),
            ("target_admission_latency_ms", 1, 60000),
        ] {
            for n in [min - 1, min, max, max + 1] {
                let mut j = json!(cfg);
                j[field] = json!(n);
                let actual = serde_json::from_value::<WarmPoolConfigV1>(j).unwrap();
                assert_eq!(actual.validate().is_ok(), (min..=max).contains(&n));
            }
        }
        cfg.enabled = false;
        cfg.max_virgin_pods = 257;
        assert!(cfg.validate().is_err());
        let manager = WarmPoolManager::new(WarmPoolConfigV1::default()).unwrap();
        assert!(!manager.is_enabled());
        assert_eq!(
            manager.admit_virgin_pod(candidate(1), 2),
            Err(WarmPoolError::WarmPoolDisabled)
        );
        assert_eq!(
            manager.claim_virgin_pod(binding(1), 1, 2),
            Err(WarmPoolError::WarmPoolDisabled)
        );
        cfg.schema_version = "old".into();
        assert!(cfg.validate().is_err());
        for (field, max) in [
            ("max_active_workers", 100),
            ("max_cpu_millicores", 1000000),
            ("max_memory_mib", 4194304),
        ] {
            for n in [0, 1, max, max + 1] {
                let mut j = json!(TenantQuotaConfigV1::default());
                j[field] = json!(n);
                let q = serde_json::from_value::<TenantQuotaConfigV1>(j).unwrap();
                assert_eq!(q.validate().is_ok(), (1..=max).contains(&n));
            }
        }
        for (field, max) in [("cpu_millicores", 64000), ("memory_mib", 262144)] {
            for n in [0, 1, max, max + 1] {
                let mut j = json!(resources());
                j[field] = json!(n);
                let q = serde_json::from_value::<PodResourceAllocationV1>(j).unwrap();
                assert_eq!(q.validate().is_ok(), (1..=max).contains(&n));
            }
        }
        for field in ["tenant_id", "mission_id", "attempt_id", "data_workspace_id"] {
            let mut j = json!(binding(1));
            j[field] = json!(uid(0));
            assert!(
                serde_json::from_value::<AttemptBindingV1>(j)
                    .unwrap()
                    .validate()
                    .is_err()
            );
        }
        for g in [0, 1, i64::MAX as u64, i64::MAX as u64 + 1] {
            let spec = AttemptBindingV1 {
                generation: g,
                ..binding(2)
            };
            assert_eq!(spec.validate().is_ok(), (1..=i64::MAX as u64).contains(&g));
        }
    }
    #[test]
    fn admission_consumes_exactly_one_slot_and_holds_it_until_confirmation() {
        let pool = WarmPoolManager::new(config()).unwrap();
        assert!(pool.is_enabled());
        assert_eq!(pool.config().max_virgin_pods, 4);
        assert!(matches!(
            pool.claim_virgin_pod(binding(0), 100, 110),
            Err(WarmPoolError::NoVirginPodAvailable)
        ));
        assert!(pool.admit_virgin_pod(candidate(1), 0).is_err());
        assert!(pool.admit_virgin_pod(candidate(1), i64::MAX).is_err());
        for (a, b) in [(0, 100), (1, 0), (100, 99)] {
            assert_eq!(
                pool.claim_virgin_pod(binding(0), a, b),
                Err(WarmPoolError::InvalidTimestamp)
            );
        }
        let id = pool.admit_virgin_pod(candidate(1), 100).unwrap();
        assert!(pool.admit_virgin_pod(candidate(1), 101).is_err());
        assert!(pool.confirm_pod_destroyed(&id, 102).is_err());
        pool.admit_virgin_pod(candidate(2), 103).unwrap();
        let quota = TenantQuotaConfigV1 {
            max_active_workers: 1,
            max_cpu_millicores: 500,
            max_memory_mib: 512,
        };
        assert!(pool.set_tenant_quota(uid(0), quota).is_err());
        pool.set_tenant_quota(uid(1), quota).unwrap();
        let receipt = pool.claim_virgin_pod(binding(1), 104, 205).unwrap();
        assert!(!receipt.within_slo);
        assert!(receipt.from_warm_pool);
        assert_eq!(receipt.pod_uid, id);
        assert_eq!(pool.pod_name_for_uid(&id).unwrap().as_deref(), Some("demo-1"));
        assert_eq!(pool.tenant_quota_usage(uid(1)).unwrap().active_workers, 1);
        assert!(matches!(
            pool.claim_virgin_pod(binding(1), 205, 206),
            Err(WarmPoolError::AttemptAlreadyBound)
        ));
        assert!(matches!(
            pool.claim_virgin_pod(binding(2), 205, 206),
            Err(WarmPoolError::TenantQuotaExceeded(_))
        ));
        assert_eq!(pool.virgin_pool_len().unwrap(), 1);
        assert!(pool.confirm_pod_destroyed(&id, 206).is_err());
        pool.begin_pod_termination(&id, TerminationReasonV1::AttemptCompleted, 207)
            .unwrap();
        pool.begin_pod_termination(&id, TerminationReasonV1::AttemptFailed, 209)
            .unwrap();
        assert_eq!(pool.pending_destruction_pods().unwrap(), [id.clone()]);
        assert_eq!(pool.status_snapshot(uid(1)).unwrap().pending_destruction_pods, 1);
        assert_eq!(pool.tenant_quota_usage(uid(1)).unwrap().allocated_memory_mib, 512);
        assert!(matches!(
            pool.claim_virgin_pod(binding(2), 208, 209),
            Err(WarmPoolError::TenantQuotaExceeded(_))
        ));
        pool.confirm_pod_destroyed(&id, 210).unwrap();
        pool.confirm_pod_destroyed(&id, 211).unwrap();
        assert_eq!(
            pool.tenant_quota_usage(uid(1)).unwrap(),
            TenantQuotaUsageV1::default()
        );
        let second = pool.claim_virgin_pod(binding(2), 211, 212).unwrap();
        assert_eq!(second.pod_uid, pod(2));
        assert_eq!(pool.active_or_pending_pod_uids().unwrap().len(), 1);
        assert!(matches!(
            pool.admit_virgin_pod(candidate(1), 212),
            Err(WarmPoolError::PodAlreadyTerminated { .. })
        ));
        assert!(!pool.audit_events_for_tenant(uid(1)).unwrap().is_empty());
        assert!(!pool.pool_lifecycle_audit_events().unwrap().is_empty());
    }
    #[test]
    fn queue_expiry_uses_inclusive_instant_and_keeps_fifo() {
        let cfg = WarmPoolConfigV1 {
            max_virgin_pods: 2,
            ..config()
        };
        let p = WarmPoolManager::new(cfg).unwrap();
        p.admit_virgin_pod(candidate(3), 100).unwrap();
        p.admit_virgin_pod(candidate(4), 101).unwrap();
        assert_eq!(
            p.admit_virgin_pod(candidate(5), 103),
            Err(WarmPoolError::PoolCapacityReached)
        );
        assert!(p.recycle_expired_virgin_pods(0).is_err());
        assert!(p.recycle_expired_virgin_pods(1099).unwrap().is_empty());
        assert_eq!(p.recycle_expired_virgin_pods(1100).unwrap(), [pod(3)]);
        assert_eq!(p.virgin_pool_len().unwrap(), 1);
        p.admit_virgin_pod(candidate(5), 1100).unwrap();
        assert_eq!(
            p.claim_virgin_pod(binding(4), 1100, 1100).unwrap().pod_uid,
            pod(4)
        );
        p.begin_pod_termination(&pod(5), TerminationReasonV1::PoolDrained, 1101)
            .unwrap();
        assert_eq!(p.virgin_pool_len().unwrap(), 0);
        assert_eq!(p.pending_destruction_pods().unwrap(), [pod(3), pod(5)]);
        for id in [pod(3), pod(5)] {
            p.confirm_pod_destroyed(&id, 1102).unwrap();
        }
        assert!(p.pending_destruction_pods().unwrap().is_empty());
        assert_eq!(p.tenant_quota_usage(uid(1)).unwrap().active_workers, 1);
    }
    #[test]
    fn cold_launch_exhausts_each_resource_and_never_partially_accounts() {
        for (workers, cpu, mem) in [(1, 2000, 2048), (2, 999, 2048), (2, 2000, 1023), (2, 1000, 1024)] {
            let p = WarmPoolManager::new(config()).unwrap();
            p.set_tenant_quota(
                uid(1),
                TenantQuotaConfigV1 {
                    max_active_workers: workers,
                    max_cpu_millicores: cpu,
                    max_memory_mib: mem,
                },
            )
            .unwrap();
            assert!(cold(&p, 1, binding(1), 0).is_err());
            assert!(!cold(&p, 1, binding(1), 10).unwrap().from_warm_pool);
            assert!(matches!(
                cold(&p, 1, binding(1), 10),
                Err(WarmPoolError::PodAlreadyBound { .. })
            ));
            assert_eq!(
                cold(&p, 2, binding(1), 10),
                Err(WarmPoolError::AttemptAlreadyBound)
            );
            let success = workers == 2 && cpu >= 1000 && mem >= 1024;
            assert_eq!(cold(&p, 2, binding(2), 11).is_ok(), success);
            let held = p.tenant_quota_usage(uid(1)).unwrap();
            assert_eq!(held.active_workers, if success { 2 } else { 1 });
            assert_eq!(held.allocated_cpu_millicores, held.active_workers as u64 * 500);
            assert_eq!(held.allocated_memory_mib, held.active_workers as u64 * 512);
            assert!(
                p.begin_pod_termination(&pod(1), TerminationReasonV1::AttemptFailed, 0)
                    .is_err()
            );
            assert!(p.confirm_pod_destroyed(&pod(1), 0).is_err());
            assert!(p.confirm_pod_destroyed(&pod(9), 5).is_err());
            assert!(
                p.begin_pod_termination(&pod(9), TerminationReasonV1::AttemptCompleted, 9)
                    .is_err()
            );
            assert!(p.terminate_pods_for_mission(uid(1), uid(10), 0).is_err());
            assert_eq!(
                p.terminate_pods_for_mission(uid(1), uid(10), 20).unwrap().len(),
                held.active_workers as usize
            );
            assert!(
                p.terminate_pods_for_mission(uid(1), uid(10), 21)
                    .unwrap()
                    .is_empty()
            );
        }
    }
    #[test]
    fn workspace_stop_applies_to_the_selected_data_workspace_only() {
        let p = WarmPoolManager::new(config()).unwrap();
        cold(&p, 1, binding(1), 1).unwrap();
        cold(
            &p,
            2,
            AttemptBindingV1 {
                data_workspace_id: Some(uid(21)),
                ..binding(2)
            },
            2,
        )
        .unwrap();
        cold(
            &p,
            3,
            AttemptBindingV1 {
                data_workspace_id: None,
                ..binding(3)
            },
            3,
        )
        .unwrap();
        assert_eq!(
            p.terminate_pods_for_data_workspace(uid(1), uid(20), 4).unwrap(),
            [pod(1)]
        );
        assert!(
            p.terminate_pods_for_data_workspace(uid(1), uid(20), 5)
                .unwrap()
                .is_empty()
        );
        assert!(p.terminate_pod_by_uid(uid(1), pod(2).as_str(), 5).unwrap());
        assert!(!p.terminate_pod_by_uid(uid(1), pod(2).as_str(), 6).unwrap());
        assert_eq!(p.terminate_pods_for_tenant(uid(1), 7).unwrap(), [pod(3)]);
        assert_eq!(p.pending_destruction_pods().unwrap().len(), 3);
        assert_eq!(p.status_snapshot(uid(1)).unwrap().bound_pods, 0);
    }
    #[test]
    fn reopening_after_specialization_error_keeps_pending_work_and_quota() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("attempt.sqlite");
        {
            let p = WarmPoolManager::open_durable(&file, config()).unwrap();
            p.admit_virgin_pod(candidate(1), 10).unwrap();
            let failed = p.claim_virgin_pod_with_specializer(binding(1), 11, 12, |_| Err("not ready"));
            assert!(matches!(failed, Err(WarmPoolError::SpecializationFailed { .. })));
        }
        {
            let p = WarmPoolManager::open_durable(&file, config()).unwrap();
            assert_eq!(p.pending_destruction_pods().unwrap(), [pod(1)]);
            assert_eq!(p.tenant_quota_usage(uid(1)).unwrap().active_workers, 1);
            assert!(matches!(
                p.claim_virgin_pod(binding(1), 14, 15),
                Err(WarmPoolError::AttemptAlreadyBound)
            ));
            p.confirm_pod_destroyed(&pod(1), 16).unwrap();
        }
        let p = WarmPoolManager::open_durable(&file, config()).unwrap();
        assert_eq!(p.tenant_quota_usage(uid(1)).unwrap().active_workers, 0);
        assert!(p.pending_destruction_pods().unwrap().is_empty());
        assert!(p.active_or_pending_pod_uids().unwrap().is_empty());
    }
    #[test]
    fn restart_preserves_all_mission_kinds_and_termination_reasons() {
        use CloudMissionKindV1::*;
        use TerminationReasonV1::*;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("branch.sqlite");
        let p = WarmPoolManager::open_durable(&file, config()).unwrap();
        let kinds = [
            WorkflowRun,
            AutomationReplay,
            CodeDiagnosticJ05,
            WebResearch,
            CommitReview,
        ];
        let reasons = [
            AttemptCompleted,
            AttemptFailed,
            AttemptCancelled,
            SuspendedForApproval,
            RevokedKillSwitch,
            TtlExpired,
            SpecializationFailed,
            PoolDrained,
        ];
        for (n, reason) in reasons.iter().enumerate() {
            let i = n as u128;
            let source = AttemptBindingV1 {
                mission_kind: kinds[n % kinds.len()],
                ..binding(i)
            };
            cold(&p, i, source, 10).unwrap();
            p.begin_pod_termination(&pod(i), *reason, 20).unwrap();
            if n % 2 == 0 {
                p.confirm_pod_destroyed(&pod(i), 25).unwrap();
            }
        }
        let before = p.status_snapshot(uid(1)).unwrap();
        drop(p);
        let reopened = WarmPoolManager::open_durable(&file, config()).unwrap();
        assert_eq!(reopened.status_snapshot(uid(1)).unwrap(), before);
        for (n, reason) in reasons.iter().enumerate() {
            match reopened.pod_state(&pod(n as u128)).unwrap().unwrap() {
                WarmPodStateV1::Terminated {
                    binding: Some(b),
                    reason: r,
                    destroyed_confirmed,
                    ..
                } => {
                    assert_eq!(r, *reason);
                    assert_eq!(b.mission_kind, kinds[n % kinds.len()]);
                    assert_eq!(destroyed_confirmed, n % 2 == 0);
                }
                _ => panic!("unexpected state on restart"),
            }
        }
    }
    #[test]
    fn r013_reopening_must_not_erase_the_observed_specialization_latency() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("latency.sqlite");
        let cfg = WarmPoolConfigV1 {
            target_admission_latency_ms: 1,
            ..config()
        };
        let p = WarmPoolManager::open_durable(&file, cfg.clone()).unwrap();
        let id = p.admit_virgin_pod(candidate(1), 10).unwrap();
        let receipt = p
            .claim_virgin_pod_with_specializer(binding(1), 10, 10, |_| {
                std::thread::sleep(std::time::Duration::from_millis(12));
                Ok(())
            })
            .unwrap();
        assert!(!receipt.within_slo);
        let before = latency(&p, &id);
        assert_eq!(before, receipt.admission_latency_ms);
        drop(p);
        let reopened = WarmPoolManager::open_durable(&file, cfg).unwrap();
        assert_eq!(latency(&reopened, &id), before);
    }
    #[test]
    fn r014_termination_time_cannot_precede_the_binding_it_ends() {
        let p = WarmPoolManager::new(config()).unwrap();
        cold(&p, 2, binding(2), 100).unwrap();
        let result = p.begin_pod_termination(&pod(2), TerminationReasonV1::AttemptCompleted, 99);
        assert!(
            result.is_err(),
            "termination appeared one millisecond before binding"
        );
    }
    #[test]
    fn pod_identity_formatting_rejects_empty_and_unrepresentable_runtime_names() {
        assert!(PodUidV1::new(Uuid::nil()).is_err());
        assert!(PodUidV1::parse("incomplete").is_err());
        assert!(PodUidV1::parse(&uid(2).simple().to_string()).is_err());
        let ordinary = pod(7);
        let rt: PodUidV1 = serde_json::from_value(json!(ordinary)).unwrap();
        assert_eq!(ordinary, rt);
        for name in ["", "-x", "X", "x-", "x_y", &"y".repeat(64)] {
            let m = WarmPoolManager::new(config()).unwrap();
            let c = VirginPodCandidateV1 {
                pod_name: name.to_owned(),
                ..candidate(1)
            };
            assert!(m.admit_virgin_pod(c, 1).is_err());
            let c = VirginPodCandidateV1 {
                namespace: name.to_owned(),
                ..candidate(2)
            };
            assert!(m.admit_virgin_pod(c, 2).is_err());
            assert!(
                m.register_cold_pod_binding(
                    pod(1),
                    name.into(),
                    "demo".into(),
                    None,
                    resources(),
                    binding(1),
                    1
                )
                .is_err()
            );
            assert!(
                m.register_cold_pod_binding(
                    pod(2),
                    "demo".into(),
                    name.into(),
                    None,
                    resources(),
                    binding(2),
                    1
                )
                .is_err()
            );
            assert_eq!(m.virgin_pool_len().unwrap(), 0);
            assert_eq!(m.tenant_quota_usage(uid(1)).unwrap().active_workers, 0);
        }
        let m = WarmPoolManager::new(config()).unwrap();
        let c = VirginPodCandidateV1 {
            pod_name: "123-45".into(),
            namespace: "0-a".into(),
            image_ref: format!("123/worker:v2@sha256:{}", "1".repeat(64)),
            ..candidate(1)
        };
        let id = m.admit_virgin_pod(c, 2).unwrap();
        assert_eq!(m.pod_name_for_uid(&id).unwrap().as_deref(), Some("123-45"));
        assert_eq!(
            m.register_cold_pod_binding(
                id.clone(),
                "active".into(),
                "demo".into(),
                Some(&RuntimeClassObservation {
                    name: "gvisor".into(),
                    handler: "runsc".into()
                }),
                resources(),
                binding(1),
                2
            ),
            Err(WarmPoolError::PodAlreadyBound { pod_uid: id })
        );
    }
    #[test]
    fn malformed_build_reference_does_not_consume_a_pool_slot() {
        let m = WarmPoolManager::new(config()).unwrap();
        let valid = dig();
        let huge = "z".repeat(257);
        for image_ref in [
            "missing".to_string(),
            format!("@{valid}"),
            format!("bad..ref@{valid}"),
            format!("a//b@{valid}"),
            format!("q?/v1@{valid}"),
            format!("A/v1@{valid}"),
            format!("{huge}@{valid}"),
            format!("z/v1@sha256:{}", "0".repeat(63)),
            format!("z/v1@sha256:{}", "g".repeat(64)),
        ] {
            let c = VirginPodCandidateV1 {
                image_ref,
                ..candidate(1)
            };
            assert!(m.admit_virgin_pod(c, 1).is_err());
            assert_eq!(m.virgin_pool_len().unwrap(), 0);
        }
        assert!(m.admit_virgin_pod(candidate(1), 2).is_ok());
    }
    #[test]
    fn recovery_rejects_inconsistent_terminal_flags_and_missing_binding() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("restored.sqlite");
        let p = WarmPoolManager::open_durable(&file, config()).unwrap();
        cold(&p, 1, binding(1), 10).unwrap();
        drop(p);
        {
            let tx = Connection::open(&file).unwrap();
            tx.execute("UPDATE cloud_pod_bindings_v1 SET destroyed_confirmed=1", [])
                .unwrap();
        }
        assert!(matches!(
            WarmPoolManager::open_durable(&file, config()),
            Err(WarmPoolError::DurableStoreFailure(_))
        ));
        {
            let tx = Connection::open(&file).unwrap();
            tx.execute("UPDATE cloud_pod_bindings_v1 SET destroyed_confirmed=0", [])
                .unwrap();
        }
        let p = WarmPoolManager::open_durable(&file, config()).unwrap();
        let v = p.admit_virgin_pod(candidate(2), 50).unwrap();
        p.begin_pod_termination(&v, TerminationReasonV1::PoolDrained, 55)
            .unwrap();
        p.confirm_pod_destroyed(&v, 60).unwrap();
        {
            let tx = Connection::open(&file).unwrap();
            tx.execute("DELETE FROM cloud_pod_bindings_v1", []).unwrap();
        }
        assert!(matches!(
            p.begin_pod_termination(&pod(1), TerminationReasonV1::AttemptFailed, 70),
            Err(WarmPoolError::DurableStoreFailure(_))
        ));
        assert_eq!(p.status_snapshot(uid(1)).unwrap().bound_pods, 1);
        assert_eq!(p.tenant_quota_usage(uid(1)).unwrap().active_workers, 1);
    }
    #[test]
    fn assignment_selection_before_and_after_completion() {
        let p = WarmPoolManager::new(config()).unwrap();
        let unassigned = pod(1);
        assert!(
            p.verify_pod_owner(&unassigned, uid(1), uid(10), uid(101))
                .is_err()
        );
        p.admit_virgin_pod(candidate(1), 1).unwrap();
        assert!(
            p.verify_pod_owner(&unassigned, uid(1), uid(10), uid(101))
                .is_err()
        );
        p.claim_virgin_pod(binding(1), 2, 3).unwrap();
        p.verify_pod_owner(&unassigned, uid(1), uid(10), uid(101))
            .unwrap();
        assert!(
            p.verify_pod_owner(&unassigned, uid(1), uid(11), uid(101))
                .is_err()
        );
        assert!(
            p.verify_pod_owner(&unassigned, uid(1), uid(10), uid(102))
                .is_err()
        );
        assert!(
            p.terminate_pods_for_mission(uid(1), uid(11), 4)
                .unwrap()
                .is_empty()
        );
        assert!(!p.terminate_pod_by_uid(uid(1), pod(8).as_str(), 4).unwrap());
        p.begin_pod_termination(&unassigned, TerminationReasonV1::AttemptCompleted, 5)
            .unwrap();
        assert!(
            p.verify_pod_owner(&unassigned, uid(1), uid(10), uid(101))
                .is_err()
        );
    }
    #[test]
    fn overview_counts_follow_distinct_organizations_and_mission_identifiers() {
        let p = WarmPoolManager::new(config()).unwrap();
        let x = AttemptBindingV1 {
            tenant_id: uid(42),
            ..binding(2)
        };
        cold(&p, 1, binding(1), 10).unwrap();
        cold(&p, 2, x, 11).unwrap();
        assert_eq!(p.status_snapshot(uid(1)).unwrap().bound_pods, 1);
        assert_eq!(p.status_snapshot(uid(42)).unwrap().bound_pods, 1);
        let first = p.terminate_pods_for_data_workspace(uid(1), uid(20), 12).unwrap();
        assert_eq!(first, vec![pod(1)]);
        assert_eq!(p.status_snapshot(uid(42)).unwrap().pending_destruction_pods, 0);
        assert!(
            p.terminate_pods_for_mission(uid(1), uid(10), 13)
                .unwrap()
                .is_empty()
        );
        assert!(p.terminate_pods_for_tenant(uid(1), 14).unwrap().is_empty());
        assert_eq!(p.terminate_pods_for_tenant(uid(42), 15).unwrap(), vec![pod(2)]);
        assert_eq!(p.pending_destruction_pods().unwrap().len(), 2);
    }
    #[test]
    fn concurrent_qualification_of_one_attempt_yields_one_winner() {
        use std::sync::{Arc, Barrier};
        let manager = Arc::new(WarmPoolManager::new(config()).unwrap());
        let gate = Arc::new(Barrier::new(2));
        let threads: Vec<_> = (1..=2)
            .map(|id| {
                let p = manager.clone();
                let barrier = gate.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    cold(&p, id, binding(1), 15)
                })
            })
            .collect();
        let replies: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(replies.iter().filter(|x| x.is_ok()).count(), 1);
        assert_eq!(
            replies
                .iter()
                .filter(|x| matches!(x, Err(WarmPoolError::AttemptAlreadyBound)))
                .count(),
            1
        );
        assert_eq!(manager.status_snapshot(uid(1)).unwrap().bound_pods, 1);
        assert_eq!(manager.tenant_quota_usage(uid(1)).unwrap().active_workers, 1);
    }
}
'''


CHECKS["m321_suite"]+=r'''
#[test]
fn synthetic_invalid_rows_are_independent_from_valid_receipts() {
    let c = database();
    for (n, kind) in [
        (1, M321_PERSONAL_EGRESS_REQUEST_KIND),
        (2, M321_BATCH_APPROVAL_KIND),
        (3, M321_SUITE_PROVISION_WORKSPACE_KIND),
    ] {
        c.execute(
            "INSERT INTO events VALUES (?1,?2,'bad','bad','{','2027-01-01')",
            params![n, kind],
        )
        .unwrap();
    }
    event(
        &c,
        4,
        M321_SUITE_PROVISION_WORKSPACE_KIND,
        json!({"shape":"incomplete"}),
    );
    event(
        &c,
        5,
        M321_BATCH_APPROVAL_KIND,
        json!({"succeeded":[{},{"id":"req_11"}]}),
    );
    event(
        &c,
        6,
        M321_SUITE_PROVISION_WORKSPACE_KIND,
        json!({
            "receipt_id":"one","idempotency_key":"chosen","slug":"atelier",
            "display_name":"Atelier","idp_group":"g","security_profile":"demo","apps":[],"results":[],
            "audited_at":"2027-01-01","audit_event_id":"existing","audit_hash":"original"
        }),
    );
    assert_eq!(
        find_receipt(&c, "chosen", "none")
            .unwrap()
            .unwrap()
            .audit_event_id,
        "existing"
    );
    assert_eq!(
        find_receipt(&c, "no", "atelier").unwrap().unwrap().audit_hash,
        "original"
    );
    assert!(pending(&c, None).unwrap().is_empty());
    assert_eq!(load_resolved_request_ids(&c).unwrap().len(), 1);
    assert!(history(&c, "local", "key").unwrap().is_empty());
    for (method, billable) in [(2, false), (1, true)] {
        let mut a = allocation(2);
        a.method_version = method;
        a.billable = billable;
        insert(&c, &a);
        assert!(page(&c, None, 10).is_err());
        c.execute("DELETE FROM worker_allocations", []).unwrap();
    }
    let mut a = allocation(3);
    a.billable = true;
    let direct = Page {
        page: Body {
            items: vec![a],
            has_more: false,
        },
        after: None,
    };
    let csv = export(
        serde_json::from_value(json!({"format":"csv","ws":" ","trace":" "})).unwrap(),
        direct,
    )
    .unwrap();
    assert!(csv.as_str().unwrap().contains(",true,"));
}

#[test]
fn history_and_pending_agree_for_direct_owner_and_resolved_items() {
    let c = database();
    pending_event(&c, 1, "local");
    pending_event(&c, 2, "local");
    pending_event(&c, 3, "other");
    event(
        &c,
        4,
        M321_BATCH_APPROVAL_KIND,
        json!({"decision":"deny","succeeded":[{"id":"req_1"}]}),
    );
    let snapshots = history(&c, "local", "k1").unwrap();
    assert_eq!(snapshots.len(), 2);
    assert_eq!(snapshots[0].status, "pending");
    assert!(snapshots[0].resolved_at.is_none());
    assert_eq!(snapshots[1].status, "denied");
    assert!(snapshots[1].resolved_at.is_some());
    let feed = pending(&c, Some("local")).unwrap();
    assert_eq!(feed.len(), 1);
    assert_eq!(feed[0].request_id, snapshots[0].request_id);
    event(
        &c,
        5,
        M321_PERSONAL_EGRESS_REQUEST_KIND,
        json!({"principal_key":"k1"}),
    );
    assert_eq!(history(&c, "local", "k1").unwrap().len(), 3);
}

#[test]
fn r015_malformed_start_timestamp_is_not_evidence_for_a_time_window() {
    let c = database();
    let mut a = allocation(1);
    a.started_at = "unavailable".into();
    insert(&c, &a);
    let at = "2027-02-01T00:00:00Z";
    let p = page(&c, None, 10).unwrap();
    let q = Query {
        from_ts: Some(at.into()),
        ..Default::default()
    };
    let selected = list(q, p.clone()).unwrap();
    let file = export(serde_json::from_value(json!({"from_ts":at})).unwrap(), p).unwrap();
    assert_eq!(
        (selected.items.len(), file["requests_total"].as_u64()),
        (0, Some(0))
    );
}

#[test]
fn r016_trace_must_not_disappear_when_it_exceeds_the_utf8_limit() {
    let c = database();
    insert(&c, &allocation(9));
    insert(&c, &allocation(10));
    let p = page(&c, None, 100).unwrap();
    let label = "a".repeat(129);
    assert!(
        list(
            Query {
                trace: Some(label.clone()),
                ..Default::default()
            },
            p.clone()
        )
        .is_err()
    );
    let result = export(serde_json::from_value(json!({"trace":label})).unwrap(), p);
    assert!(
        result.is_err(),
        "Rejected trace exported {} rows",
        result.unwrap()["requests_total"]
    );
}
'''

RUST+=r'''
mod times {
    use super::*;
    use broker_registry::*;
    #[test]
    fn epoch_precedence_and_equal_deadlines() {
        let a = "2027-01-01T12:00:00Z";
        let b = "2027-01-01T13:00:00+01:00";
        let c = "2027-01-01T13:00:00.001+01:00";
        assert_eq!(timeline::earlier_deadline(a, b).unwrap(), a);
        assert_eq!(timeline::earlier_deadline(c, b).unwrap(), b);
        assert_eq!(timeline::earlier_deadline(a, c).unwrap(), a);
        assert!(timeline::earlier_deadline(a, "invalid").is_err());
        assert!(timeline::earlier_deadline("invalid", a).is_err());
        assert!(parse_time("1970-01-01T00:00:00Z").is_err());
        assert!(parse_time(&"0".repeat(65)).is_err());
        assert!(revision(i64::MAX as u64).is_ok());
        assert!(revision(i64::MAX as u64 + 1).is_err());
        assert!(conflict(true).is_ok());
        assert!(conflict(false).is_err());
        assert!(control::conflict(true).is_ok());
        assert!(control::conflict(false).is_err());
        assert_eq!(format_time(parse_time(c).unwrap()), "2027-01-01T12:00:00.001Z");
        for (raw, expected) in [
            ("a", true),
            ("", false),
            ("a\nb", false),
            (&"é".repeat(128), true),
            (&"é".repeat(129), false),
        ] {
            let record = BrokerAuthorityV1 {
                authority_id: raw.into(),
                runtime_kind: BrokerRuntimeKindV1::Docker,
            };
            assert_eq!(record.validate().is_ok(), expected);
        }
    }
    #[test]
    fn recorded_heartbeat_ends_exactly_when_lease_expires() {
        let event = BrokerHeartbeatV1 {
            version: 1,
            operation_id: uid(1).to_string(),
            expected_heartbeat_revision: 1,
            incarnation_id: uid(2).to_string(),
            sequence: 1,
        };
        event.validate().unwrap();
        for change in [
            BrokerHeartbeatV1 {
                version: 2,
                ..event.clone()
            },
            BrokerHeartbeatV1 {
                sequence: 0,
                ..event.clone()
            },
            BrokerHeartbeatV1 {
                sequence: u64::MAX,
                ..event.clone()
            },
            BrokerHeartbeatV1 {
                operation_id: uid(0).to_string(),
                ..event.clone()
            },
            BrokerHeartbeatV1 {
                operation_id: uid(9).simple().to_string(),
                ..event.clone()
            },
        ] {
            assert!(change.validate().is_err());
        }
        let mut b = BrokerV1 {
            version: 1,
            broker_id: uid(3).to_string(),
            grant_revision: 1,
            heartbeat_revision: 1,
            credential_id: uid(4).to_string(),
            incarnation_id: event.incarnation_id.clone(),
            authorities: vec![],
            lease_seconds: 60,
            not_after: "2027-01-01T01:00:00Z".into(),
            revoked: false,
            granted_at: "2027-01-01T00:00:00Z".into(),
            revoked_at: None,
            last_heartbeat: None,
        };
        use BrokerStateV1::*;
        assert_eq!(b.view_at("2027-01-01T00:00:00Z").unwrap().state, Unseen);
        b.last_heartbeat = Some(BrokerHeartbeatReceiptV1 {
            incarnation_id: event.incarnation_id,
            sequence: 1,
            received_at: "2027-01-01T00:00:01Z".into(),
            lease_expires_at: "2027-01-01T00:01:01Z".into(),
            heartbeat_provenance: BrokerClaimProvenanceV1::Declared,
            reception_provenance: BrokerReceptionProvenanceV1::Observed,
        });
        for (at, expect) in [
            ("00:00:00.999", ClockUncertain),
            ("00:00:01.000", Current),
            ("00:01:00.999", Current),
            ("00:01:01.000", Stale),
            ("00:59:59.999", Stale),
            ("01:00:00.000", Expired),
        ] {
            let view = b.view_at(&format!("2027-01-01T{at}Z")).unwrap();
            assert_eq!(view.state, expect);
            assert!(!view.runtime_inventory_complete);
        }
        b.incarnation_id = uid(90).to_string();
        assert_eq!(b.view_at("2027-01-01T00:00:05Z").unwrap().state, Unseen);
        b.revoked = true;
        assert_eq!(b.view_at("2027-01-01T00:00:06Z").unwrap().state, Revoked);
    }
    #[test]
    fn exact_slug_and_dashboard_boundaries() {
        assert_eq!(
            aifm::model::normalize_data_workspace_slug(&format!("{} z", "a".repeat(63))).unwrap(),
            "a".repeat(63)
        );
        let root = "https://home.arpa";
        let dest = "https://ai-guard.qa.k8s.home.arpa/workspaces";
        let proxy = "https://ws-ai-guard.qa.k8s.home.arpa";
        assert_eq!(
            workspace::resolve_worker_return_url(Some(dest), Some(proxy)).as_deref(),
            Some(dest)
        );
        assert_eq!(
            workspace::resolve_worker_return_url(Some(root), None).as_deref(),
            Some(root)
        );
        let public = "https://ws-ai-guard.airgap.demo.ovpt.ai";
        assert_eq!(
            workspace::resolve_worker_return_url(Some(root), Some(public)).as_deref(),
            Some("https://ai-guard.airgap.demo.ovpt.ai/workspaces")
        );
        assert_eq!(
            workspace::resolve_worker_aifm_public_url(
                Some("https://aifm.airgap.demo.ovpt.ai/skills"),
                Some(public)
            )
            .as_deref(),
            Some("https://aifm.airgap.demo.ovpt.ai")
        );
    }
}
'''

if __name__=="__main__":
    sys.exit(main())
