"""Offline branch tests against the checked-out AI-Guard Rust reporting and timeline code.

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
    project(work, "src/guard_v1/wire.rs", [(40,65)])
    project(work, "src/identity/types.rs", [(333,347)])
    project(work, "src/identity/access.rs", [(153,195)])
    project(work, "src/audit/guard_v1.rs", [(14,14),(17,17)])
    project(work, "src/audit/egress_decisions.rs", [(34,34),(36,37)])
    project(work, "src/audit/human/trends.rs", [(6,52),(85,105),(142,163)], {
        141:"fn journal(rows:&mut rusqlite::Rows<'_>, buckets:&mut [Bucket])->anyhow::Result<()> {",
    })
    # These are data projections only. The sample contains a single synthetic
    # context. No identity, server, access path, or decision engine is run.
    project(work, "src/audit/human/guard_telemetry.rs",
            [(24,132),(148,169),(416,532),(574,586),(636,731),(913,951),
             (962,1058),(1069,1139),(1203,1343)], {
                635:"fn observe(tx:&Connection,window:TrendWindow,evaluated_at:DateTime<Utc>,admin_org_view:bool)->anyhow::Result<View> {",
                1140:"kill_switches: GuardTelemetrySectionCoverageV1::unavailable() };",
                1141:"Ok(View{verdicts,latency_ms,buckets,egress_blocked,egress_allowed,active_grant_ids,recent_blocks,coverage})}",
                1202:"fn approvals(tx:&Connection,now_ms:i64,admin_approvals:bool,can_decide:bool)->anyhow::Result<Vec<HumanApprovalItemV1>>{",
                1344:"Ok(items)}",
            })
    project(work, "src/control/session_control.rs", [(257,296)])
    project(work, "src/control/owned_conversation.rs", [(178,187)])
    # Keep the application SELECT, epoch checks, state ordering and emitted
    # messages intact. Supply typed stage observations in place of remote I/O.
    project(work, "src/audit/session_message/timeline.rs",
            [(37,46),(224,237),(240,249),(252,253),(255,258),(260,264),
             (268,273),(275,278),(280,289),(291,320)], {
                238:"let receipt = &binding.events[&id];",
                239:"let enqueue = receipt;",
                254:"&& let Some(seq) = receipt.expiration",
                259:"&& let Some((stored,record)) = &receipt.previous",
                265:"let issue=receipt.issue;",
                266:"let sent=receipt.sent;",
                267:"let ack=receipt.ack;",
                274:"let uncertainty=receipt.uncertainty;",
                279:"let committed=receipt.committed;",
                290:"if let Some((stored,_))=receipt.result {",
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


CHECKS={}
RUST=r'''
#![allow(dead_code, unused_imports, unused_variables, private_interfaces)]
use anyhow::Context;
use chrono::{DateTime, SecondsFormat, TimeDelta, TimeZone, Utc};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;
mod audit {
    pub mod guard_v1 {
        include!("src/audit/guard_v1.rs");
    }
    pub mod egress_decisions {
        include!("src/audit/egress_decisions.rs");
    }
}
use audit::{egress_decisions::*, guard_v1::*};
include!("src/identity/types.rs");
include!("src/identity/access.rs");
include!("src/guard_v1/wire.rs");
include!("src/audit/human/trends.rs");
include!("src/audit/human/guard_telemetry.rs");
#[derive(Deserialize)]
struct Event {
    id: String,
    data: Value,
    session_id: Option<String>,
}
struct View {
    verdicts: GuardVerdictTotalsV1,
    latency_ms: GuardLatencySummaryV1,
    buckets: Vec<GuardTelemetryBucketV1>,
    egress_blocked: u64,
    egress_allowed: u64,
    active_grant_ids: HashSet<String>,
    recent_blocks: Vec<GuardEgressBlockItemV1>,
    coverage: GuardTelemetryCoverageV1,
}
fn db() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE events(seq INTEGER PRIMARY KEY, received_at TEXT, kind TEXT, payload TEXT);
 CREATE TABLE guard_v1_evaluations(audit_seq INTEGER PRIMARY KEY,evaluation_id TEXT,decision TEXT,observed_at_ms INTEGER,expires_at_ms INTEGER,action_id TEXT DEFAULT 'run',reason_code TEXT DEFAULT 'APPROVAL_REQUIRED',reason_message TEXT DEFAULT 'Review workspace',policy_version TEXT DEFAULT '1',target_scope TEXT DEFAULT 'workspace',intent_digest TEXT DEFAULT 'digest',audit_hash TEXT DEFAULT 'sample');").unwrap();
    c
}
fn moment() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2027, 1, 1, 12, 0, 0).unwrap()
}
fn date(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn event(db: &Connection, kind: &str, time: DateTime<Utc>, data: Value) -> i64 {
    let id = format!("ev-{}", db.last_insert_rowid() + 1);
    db.execute(
        "INSERT INTO events(received_at,kind,payload) VALUES(?1,?2,?3)",
        params![date(time), kind, json!({"id":id,"data":data}).to_string()],
    )
    .unwrap();
    db.last_insert_rowid()
}
fn eval(
    db: &Connection,
    id: &str,
    kind: &str,
    time: DateTime<Utc>,
    expiry: Option<i64>,
    extra: Value,
) {
    let row = event(db, EVALUATE_KIND, time, extra);
    db.execute("INSERT INTO guard_v1_evaluations(audit_seq,evaluation_id,decision,observed_at_ms,expires_at_ms) VALUES(?1,?2,?3,?4,?5)",params![row,id,kind,time.timestamp_millis(),expiry]).unwrap();
}
fn decision(db: &Connection, when: DateTime<Utc>, result: &str) {
    event(
        db,
        DECISION_KIND,
        when,
        json!({"decision":{"outcome":result,"reason":"review"},"request":{"authority":"demo.invalid","binding":{"session_id":"scope"}}}),
    );
}
fn read(c: &Connection) -> View {
    observe(c, TrendWindow::Hour, moment(), true).unwrap()
}
#[test]
fn empty_values_are_distinct_from_unavailable() {
    let c = db();
    for (window, count) in [
        (TrendWindow::Hour, 12),
        (TrendWindow::SixHours, 12),
        (TrendWindow::Day, 24),
        (TrendWindow::Week, 7),
    ] {
        let v = observe(&c, window, moment(), true).unwrap();
        assert_eq!(v.buckets.len(), count);
        assert_eq!(v.coverage.verdicts.status, "observed");
        assert!(!v.coverage.verdicts.truncated);
        assert_eq!(v.coverage.verdicts.sample_limit, Some(4096));
        assert!(
            v.buckets
                .iter()
                .all(|b| b.count == 0 && b.p50_ms.is_none() && b.p95_ms.is_none())
        );
        assert_eq!(v.latency_ms.samples, 0);
        assert!(v.latency_ms.p50.is_none());
        assert!(v.latency_ms.p95.is_none());
        assert_eq!(v.coverage.egress.status, "observed");
    }
    let unavailable = observe(&c, TrendWindow::Day, moment(), false).unwrap();
    assert_eq!(unavailable.coverage.verdicts.status, "unavailable");
    assert_eq!(unavailable.coverage.verdicts.sample_limit, None);
    c.execute_batch("DROP TABLE guard_v1_evaluations").unwrap();
    assert_eq!(read(&c).coverage.verdicts.status, "unavailable");
    assert!(approvals(&c, 0, true, true).unwrap().is_empty());
}
#[test]
fn all_windows_respect_submillisecond_offsets_and_the_upper_bound() {
    let c = db();
    let end = moment() + TimeDelta::microseconds(123456);
    let start = end - TimeDelta::hours(1);
    for (id, kind, t, duration) in [
        (
            "first",
            "allow",
            start + TimeDelta::milliseconds(1),
            Some(1000),
        ),
        (
            "second",
            "require_approval",
            start + TimeDelta::minutes(5) + TimeDelta::milliseconds(1),
            Some(2100),
        ),
        ("third", "deny", end, None),
        (
            "outside",
            "allow",
            end + TimeDelta::milliseconds(1),
            Some(9000),
        ),
        ("before", "allow", start, Some(3300)),
        (
            "ignored",
            "not_a_verdict",
            end - TimeDelta::seconds(1),
            Some(7600),
        ),
        ("negative", "deny", end - TimeDelta::minutes(1), Some(-1)),
    ] {
        eval(&c, id, kind, t, None, json!({"duration_us":duration}));
    }
    let v = observe(&c, TrendWindow::Hour, end, true).unwrap();
    assert_eq!(
        (
            v.verdicts.allow,
            v.verdicts.require_approval,
            v.verdicts.deny
        ),
        (1, 1, 2)
    );
    assert_eq!(
        (v.latency_ms.samples, v.latency_ms.p50, v.latency_ms.p95),
        (2, Some(1.0), Some(2.1))
    );
    assert_eq!(v.buckets[0].allow, 1);
    assert_eq!(v.buckets[1].require_approval, 1);
    assert_eq!(v.buckets[11].deny, 2);
    assert_eq!(v.buckets.iter().map(|b| b.count).sum::<u64>(), 4);
}
#[test]
fn sample_limits_are_signalled_independently_only_when_exceeded() {
    let c = db();
    let t = moment() - TimeDelta::seconds(1);
    c.execute_batch("BEGIN").unwrap();
    for i in 0..4096 {
        eval(&c, &i.to_string(), "allow", t, None, json!({}));
        if i < 2000 {
            decision(&c, t, "deny");
        }
        event(&c, GRANT_ISSUED_KIND, t, json!({"grant_id":i.to_string()}));
    }
    c.execute_batch("COMMIT").unwrap();
    let v = read(&c);
    assert_eq!(v.verdicts.allow, 4096);
    assert_eq!(v.egress_blocked, 2000);
    assert_eq!(v.active_grant_ids.len(), 4096);
    assert!(
        !v.coverage.verdicts.truncated
            && !v.coverage.egress.truncated
            && !v.coverage.egress_grants.unwrap().truncated
    );
    eval(&c, "new", "deny", t, None, json!({}));
    let more = read(&c);
    assert!(
        more.coverage.verdicts.truncated
            && !more.coverage.egress.truncated
            && !more.coverage.egress_grants.unwrap().truncated
    );
    assert_eq!((more.verdicts.allow, more.verdicts.deny), (4095, 1));
    decision(&c, t, "allow");
    event(&c, GRANT_REVOKED_KIND, t, json!({"grant_id":"4000"}));
    let all = read(&c);
    assert!(all.coverage.egress.truncated && all.coverage.egress_grants.unwrap().truncated);
    assert_eq!((all.egress_blocked, all.egress_allowed), (1999, 1));
    assert_eq!(all.recent_blocks.len(), 25);
    assert_eq!(all.active_grant_ids.len(), 4094);
    assert!(!all.active_grant_ids.contains("0") && !all.active_grant_ids.contains("4000"));
}
#[test]
fn interval_and_chronological_replay_restore_the_expected_visible_count() {
    let c = db();
    let t = moment() - TimeDelta::hours(2);
    let z = moment().timestamp_millis();
    for data in [
        json!({"grant_id":"before","not_before_ms":z+1}),
        json!({"grant_id":"just","not_before_ms":z,"expires_at_ms":z+1}),
        json!({"grant":{"grant_id":"done","expires_at_ms":z}}),
        json!({"grant":{"grant_id":"active","not_before_ms":z,"binding":{"session_id":"sess"}}}),
        json!({"grant_id":"gone"}),
        json!({"grant_id":"again"}),
        json!({"ignored":"no id"}),
    ] {
        event(&c, GRANT_ISSUED_KIND, t, data);
    }
    event(
        &c,
        GRANT_REVOKED_KIND,
        t,
        json!({"grant":{"grant_id":"gone"}}),
    );
    event(&c, GRANT_REVOKED_KIND, t, json!({"grant_id":"again"}));
    event(&c, GRANT_ISSUED_KIND, t, json!({"grant_id":"again"}));
    event(&c, GRANT_REVOKED_KIND, t, json!({}));
    c.execute(
        "INSERT INTO events(kind,payload) VALUES(?1,'{}')",
        [GRANT_ISSUED_KIND],
    )
    .unwrap();
    let v = read(&c);
    assert_eq!(
        v.active_grant_ids,
        HashSet::from(["active".to_owned(), "just".to_owned(), "again".to_owned()])
    );
    assert!(!v.coverage.egress_grants.unwrap().truncated);
}
#[test]
fn observed_destinations_keep_optional_session_and_utc_bucket() {
    let c = db();
    let t = moment() - TimeDelta::hours(1);
    decision(&c, t, "deny");
    decision(&c, t + TimeDelta::minutes(5), "allow");
    event(
        &c,
        DECISION_KIND,
        moment() - TimeDelta::milliseconds(1),
        json!({"decision":{"outcome":"deny"}}),
    );
    c.execute(
        "INSERT INTO events(received_at,kind,payload) VALUES(?1,?2,'{}')",
        params![date(t), DECISION_KIND],
    )
    .unwrap();
    let v = read(&c);
    assert_eq!((v.egress_allowed, v.egress_blocked), (1, 2));
    assert_eq!(v.buckets[0].egress_blocked, 1);
    assert_eq!(v.buckets[11].egress_blocked, 1);
    assert_eq!(v.recent_blocks[0].session_id, None);
    assert_eq!(v.recent_blocks[0].destination, "unknown");
    assert_eq!(v.recent_blocks[1].session_id.as_deref(), Some("scope"));
    assert_eq!(v.recent_blocks[1].destination, "demo.invalid");
}
#[test]
fn r017_end_of_window_must_be_exclusive_on_both_the_counter_and_the_chart() {
    let c = db();
    let t = moment();
    decision(&c, t - TimeDelta::milliseconds(1), "deny");
    decision(&c, t, "deny");
    decision(&c, t + TimeDelta::milliseconds(1), "allow");
    let v = read(&c);
    let chart = v.buckets.iter().map(|b| b.egress_blocked).sum::<u64>();
    assert_eq!(chart, 1);
    assert_eq!(
        (v.egress_blocked, v.egress_allowed, v.recent_blocks.len()),
        (chart, 0, 1)
    );
}
#[test]
fn r018_submillisecond_boundary_must_exclude_the_preceding_canonical_millisecond() {
    let c = db();
    let t = moment() + TimeDelta::microseconds(123456);
    let s = t - TimeDelta::hours(1);
    decision(&c, s, "deny");
    decision(&c, s + TimeDelta::milliseconds(1), "deny");
    let v = observe(&c, TrendWindow::Hour, t, true).unwrap();
    let chart = v.buckets.iter().map(|b| b.egress_blocked).sum::<u64>();
    assert_eq!(chart, 1);
    assert_eq!(
        v.egress_blocked,
        chart,
        "window starts at {}. Most recent stored points = {} and {}",
        s,
        date(s + TimeDelta::milliseconds(1)),
        date(s)
    );
}
#[test]
fn r019_unrepresentable_observation_should_not_invent_a_current_timestamp() {
    let c = db();
    let timestamp = moment();
    eval(&c, "test", "require_approval", timestamp, None, json!({}));
    c.execute(
        "UPDATE guard_v1_evaluations SET observed_at_ms=?1",
        [i64::MAX],
    )
    .unwrap();
    let before = Utc::now();
    let items = approvals(&c, timestamp.timestamp_millis(), true, true);
    let after = Utc::now();
    if let Ok(rows) = items {
        if let Some(row) = rows.first() {
            if let Ok(actual) = DateTime::parse_from_rfc3339(&row.requested_at) {
                assert!(
                    actual < before || actual > after,
                    "stored i64::MAX replaced by the current time"
                );
            }
        }
    }
}
#[test]
fn r020_a_workspace_scope_is_not_the_name_of_a_requester() {
    let c = db();
    let t = moment();
    let z = t.timestamp_millis();
    for owner in ["alice", "benoit"] {
        eval(
            &c,
            owner,
            "require_approval",
            t,
            Some(z + 1),
            json!({"persistent_workspace_owner":owner,"data_workspace_slug":"compta"}),
        );
    }
    let rows = approvals(&c, z, true, true).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].target_scope_label, "workspace");
    assert_eq!(rows[1].target_scope_label, "workspace");
    assert_ne!(
        (
            rows[0].requester_display_name.as_str(),
            rows[1].requester_display_name.as_str()
        ),
        ("workspace", "workspace"),
        "both requester labels repeat the target scope"
    );
}
#[test]
fn state_precedence_covers_pending_remote_denial_expiry_and_retries() {
    let c = db();
    let t = moment();
    let z = t.timestamp_millis();
    for (id, expiry) in [
        ("ok", Some(z - 1)),
        ("no", None),
        ("remote", Some(z - 1)),
        ("expired", Some(z)),
        ("soon", Some(z + 1)),
        ("no-limit", None),
    ] {
        eval(
            &c,
            id,
            "require_approval",
            t,
            expiry,
            json!({"data_workspace_slug":"atelier","data_workspace_id":"dws"}),
        );
    }
    let add = |id: &str, choice: &str| {
        event(
            &c,
            APPROVAL_DECISION_KIND,
            t,
            json!({"evaluation_id":id,"decision":choice}),
        )
    };
    add("ok", "approve");
    add("ok", "deny");
    add("no", "deny");
    event(
        &c,
        EVALUATE_KIND,
        t,
        json!({"decision":"allow","consumed_approval_evaluation_id":"remote"}),
    );
    event(
        &c,
        EVALUATE_KIND,
        t,
        json!({"decision":"allow","consumed_approval_evaluation_id":42}),
    );
    event(&c, APPROVAL_DECISION_KIND, t, json!({"legacy":"old"}));
    c.execute(
        "INSERT INTO events(kind,payload) VALUES(?1,'{}')",
        [APPROVAL_DECISION_KIND],
    )
    .unwrap();
    c.execute(
        "UPDATE guard_v1_evaluations SET reason_message=' ' WHERE evaluation_id='ok'",
        [],
    )
    .unwrap();
    let rows = approvals(&c, z, true, true).unwrap();
    assert_eq!(rows.len(), 6);
    for (id, status) in [
        ("ok", "approved"),
        ("no", "denied"),
        ("remote", "approved_remote"),
        ("expired", "expired"),
        ("soon", "pending"),
        ("no-limit", "pending"),
    ] {
        let row = rows.iter().find(|r| r.evaluation_id == id).unwrap();
        assert_eq!(row.status, status);
        assert_eq!(row.can_decide, status == "pending");
        assert_eq!(row.data_workspace_slug.as_deref(), Some("atelier"));
        assert_eq!(row.data_workspace_id.as_deref(), Some("dws"));
        if id == "ok" {
            assert!(row.action_summary.contains("run"));
        }
    }
    assert!(
        approvals(&c, z, true, false)
            .unwrap()
            .iter()
            .all(|r| !r.can_decide)
    );
    assert!(approvals(&c, z, false, false).unwrap().is_empty());
}
#[test]
fn resource_labels_keep_unicode_and_synthetic_uuids_distinct() {
    let id = "12345678-1000-4000-8000-000000000001";
    assert_eq!(format_tenant_display_name(id), id);
    assert_eq!(
        format_tenant_display_name("ops_equipe-test"),
        "Ops Equipe Test"
    );
    assert_eq!(format_tenant_display_name("---"), "---");
    for (kind, name) in [
        (ResourceKindV1::Session, "Session"),
        (ResourceKindV1::Agent, "Agent"),
        (ResourceKindV1::Sandbox, "Sandbox"),
        (ResourceKindV1::Project, "Project"),
    ] {
        let f = |v: &str| {
            format_resource_display_name(&ResourceRefV1 {
                kind,
                resource_id: v.into(),
            })
        };
        assert_eq!(f(id), format!("{name} 12345678"));
        assert_eq!(f(" Test "), format!("{name} Test"));
        assert_eq!(f(&"é".repeat(38)), format!("{name} {}", "é".repeat(32)));
    }
}
#[test]
fn journal_distinguishes_incomplete_coverage_and_no_observations() {
    let c = db();
    c.execute_batch("CREATE TABLE projected(received_at TEXT,decision TEXT,coverage TEXT);")
        .unwrap();
    let t = moment() - TimeDelta::hours(1);
    for (minute, choice, kind) in [
        (-1, Some("allow"), "native"),
        (0, Some("allow"), "native"),
        (1, Some("deny"), "observed"),
        (2, Some("review"), "native"),
        (3, None, "native"),
        (5, Some("deny"), "other"),
        (6, Some("allow"), "observed"),
        (60, Some("allow"), "native"),
    ] {
        c.execute(
            "INSERT INTO projected VALUES(?1,?2,?3)",
            params![date(t + TimeDelta::minutes(minute)), choice, kind],
        )
        .unwrap();
    }
    let mut out = buckets(TrendWindow::Hour, moment(), None);
    let mut q = c
        .prepare("SELECT received_at,decision,coverage FROM projected")
        .unwrap();
    journal(&mut q.query([]).unwrap(), &mut out).unwrap();
    let Observation::Complete(cnt) = &out[0].observation else {
        panic!()
    };
    assert_eq!(
        (cnt.allow, cnt.deny, cnt.review, cnt.unspecified),
        (1, 1, 1, 1)
    );
    assert!(matches!(out[1].observation, Observation::Indeterminate(())));
    assert!(matches!(out[11].observation, Observation::Complete(_)));
    c.execute(
        "INSERT INTO projected VALUES(?1,'missing','native')",
        [date(t)],
    )
    .unwrap();
    assert!(journal(&mut q.query([]).unwrap(), &mut out).is_err());
}
mod timeline {
    use super::*;
    include!("src/control/session_control.rs");
    include!("src/control/owned_conversation.rs");
    use ConversationCloseReasonV2 as Reason;
    use SessionConversationClosureV2 as Closure;
    use SessionMessageFactV2 as Fact;
    use SessionMessageStepV2 as Step;
    use SessionMessageTimelineV2 as Timeline;
    #[derive(Copy, Clone)]
    struct Observed {
        seq: i64,
    }
    #[derive(Copy, Clone)]
    struct Previous {
        closed: Option<Reason>,
    }
    #[derive(Default)]
    struct Activity {
        input_epoch: u64,
        audit_seq: i64,
        owned_binding_id: Option<Uuid>,
        expiration: Option<i64>,
        previous: Option<(Observed, Previous)>,
        issue: Option<Observed>,
        sent: Option<Observed>,
        ack: Option<Observed>,
        uncertainty: Option<(Observed, ())>,
        committed: Option<(Observed, Previous)>,
        result: Option<(Observed, ())>,
    }
    struct SessionConversationBindingV1 {
        session_id: String,
        input_epoch: u64,
        events: BTreeMap<Uuid, Activity>,
    }
    include!("src/audit/session_message/timeline.rs");
    fn db_rows(count: i64) -> (Connection, SessionConversationBindingV1) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE session_messages(operation_id TEXT,session_id TEXT,event_seq INTEGER)",
        )
        .unwrap();
        let mut binding = SessionConversationBindingV1 {
            session_id: "aa".into(),
            input_epoch: 1,
            events: BTreeMap::new(),
        };
        for i in 1..=count {
            let id = Uuid::from_u128(i as u128);
            db.execute(
                "INSERT INTO session_messages VALUES(?1,'aa',?2)",
                params![id.to_string(), i],
            )
            .unwrap();
            binding.events.insert(
                id,
                Activity {
                    input_epoch: 1,
                    audit_seq: i,
                    ..Default::default()
                },
            );
        }
        db.execute("INSERT INTO session_messages VALUES('other','bb',99)", [])
            .unwrap();
        (db, binding)
    }
    fn seq(i: i64) -> Observed {
        Observed { seq: i }
    }
    fn states(item: &Timeline) -> Vec<(Fact, i64)> {
        item.steps.iter().map(|s| (s.state, s.audit_seq)).collect()
    }
    #[test]
    fn zero_one_thirty_two_thirty_three_are_chronological_without_duplicates() {
        for n in [0, 1, 32, 33, 96] {
            let (db, b) = db_rows(n);
            let (items, more) = messages(&db, &b, None).unwrap();
            assert_eq!(more, n > 32);
            assert_eq!(items.len(), n.min(32) as usize);
            let ids: Vec<_> = items
                .iter()
                .map(|m| m.operation_id.as_u128() as i64)
                .collect();
            assert_eq!(ids, ((n - 31).max(1)..=n).collect::<Vec<_>>());
            for row in items {
                assert_eq!(
                    states(&row),
                    [(Fact::Queued, row.operation_id.as_u128() as i64)]
                );
            }
        }
    }
    #[test]
    fn stop_only_interrupts_unsent_work_in_the_current_epoch() {
        let (db, mut b) = db_rows(2);
        b.events.get_mut(&Uuid::from_u128(1)).unwrap().input_epoch = 0;
        let (items, _) = messages(&db, &b, Some((Closure::Stop, Some(3)))).unwrap();
        assert_eq!(states(&items[0]), [(Fact::Queued, 1)]);
        assert_eq!(items[0].closed_reason, None);
        assert_eq!(
            states(&items[1]),
            [(Fact::Queued, 2), (Fact::InterruptedByStop, 3)]
        );
        assert_eq!(items[1].closed_reason, Some(Closure::Stop));
        let (expired, _) = messages(&db, &b, Some((Closure::Expired, Some(3)))).unwrap();
        assert_eq!(states(&expired[1]), [(Fact::Queued, 2)]);
    }
    #[test]
    fn late_ack_is_ordered_after_one_uncertainty_and_before_result() {
        let (db, mut b) = db_rows(1);
        let a = b.events.values_mut().next().unwrap();
        a.issue = Some(seq(2));
        a.sent = Some(seq(3));
        a.ack = Some(seq(5));
        a.result = Some((seq(6), ()));
        a.committed = Some((
            seq(5),
            Previous {
                closed: Some(Reason::Stop),
            },
        ));
        let fence = Some((Closure::Stop, Some(4)));
        let (items, _) = messages(&db, &b, fence).unwrap();
        assert_eq!(
            states(&items[0]),
            [
                (Fact::Queued, 1),
                (Fact::EmissionAuthorized, 2),
                (Fact::Transmitted, 3),
                (Fact::DeliveryUncertain, 4),
                (Fact::LateAcknowledgement, 5),
                (Fact::TurnResult, 6)
            ]
        );
        b.events.values_mut().next().unwrap().uncertainty = Some((seq(4), ()));
        assert_eq!(messages(&db, &b, fence).unwrap().0, items);
    }
    #[test]
    fn delivery_progress_and_derived_closures_use_the_last_observed_stage() {
        let (db, mut b) = db_rows(1);
        b.events.values_mut().next().unwrap().issue = Some(seq(2));
        let fence = Some((Closure::ChannelLost, None));
        assert_eq!(
            states(&messages(&db, &b, fence).unwrap().0[0]).last(),
            Some(&(Fact::DeliveryUncertain, 2))
        );
        b.events.values_mut().next().unwrap().sent = Some(seq(3));
        assert_eq!(
            states(&messages(&db, &b, fence).unwrap().0[0]).last(),
            Some(&(Fact::DeliveryUncertain, 3))
        );
        b.events.values_mut().next().unwrap().ack = Some(seq(4));
        for close in [
            None,
            fence,
            Some((Closure::Stop, Some(4))),
            Some((Closure::Stop, Some(5))),
        ] {
            let r = messages(&db, &b, close).unwrap().0;
            assert_eq!(
                states(&r[0]),
                [
                    (Fact::Queued, 1),
                    (Fact::EmissionAuthorized, 2),
                    (Fact::Transmitted, 3),
                    (Fact::Acknowledged, 4)
                ]
            );
        }
    }
    #[test]
    fn historical_termination_reason_yields_to_expiry_and_current_fence() {
        let (db, mut b) = db_rows(1);
        b.events.values_mut().next().unwrap().owned_binding_id = Some(Uuid::from_u128(3));
        for (reason, label) in [
            (Reason::Stop, Closure::Stop),
            (Reason::Expired, Closure::Expired),
            (Reason::BrokerRotated, Closure::BrokerRotated),
            (Reason::ChannelLost, Closure::ChannelLost),
            (Reason::AttemptEnded, Closure::AttemptEnded),
            (Reason::RightsWithdrawn, Closure::RightsRevoked),
        ] {
            b.events.values_mut().next().unwrap().previous = Some((
                seq(3),
                Previous {
                    closed: Some(reason),
                },
            ));
            assert_eq!(
                messages(&db, &b, None).unwrap().0[0].closed_reason,
                Some(label)
            );
        }
        b.events.values_mut().next().unwrap().expiration = Some(2);
        assert_eq!(
            messages(&db, &b, None).unwrap().0[0].closed_reason,
            Some(Closure::Expired)
        );
        assert_eq!(
            messages(&db, &b, Some((Closure::Stop, Some(4)))).unwrap().0[0].closed_reason,
            Some(Closure::Stop)
        );
        let a = b.events.values_mut().next().unwrap();
        a.expiration = None;
        a.previous = Some((seq(3), Previous { closed: None }));
        assert_eq!(messages(&db, &b, None).unwrap().0[0].closed_reason, None);
    }
}

#[test]
fn empty_scope_and_long_unicode_labels_have_bounded_fallbacks() {
    assert_eq!(friendly_scope_label(" "), "Tenant scope");
    assert_eq!(
        friendly_action_label("APPROVAL_REQUIRED", ""),
        "High-impact action approval"
    );
    assert_eq!(
        friendly_action_label("MAINTENANCE_WINDOW", ":empty"),
        "maintenance window"
    );
    assert_eq!(
        friendly_action_label("", &"s".repeat(49)),
        "Action approval"
    );
    assert_eq!(
        friendly_action_label("LABEL", &"y".repeat(48)),
        format!("Action {}", "y".repeat(48))
    );
    assert_eq!(friendly_actor_label(" "), "System");
    assert_eq!(friendly_actor_label("user:alix"), "alix");
    assert_eq!(
        friendly_subject_label("project", "project:fe123456-1000-4000-8000-000000000001"),
        "project fe123456"
    );
    assert_eq!(
        friendly_subject_label("session", "session:s1"),
        "Session s1"
    );
    assert_eq!(
        friendly_subject_label("session", &"é".repeat(37)),
        format!("Session {}", "é".repeat(32))
    );
    assert_eq!(
        friendly_actor_label(&"😄".repeat(81))
            .encode_utf16()
            .count(),
        160
    );
    assert_eq!(truncate_chars("a😄", 2), "a");
    let end = moment();
    let floor = end - TimeDelta::minutes(55);
    let out = buckets(TrendWindow::Hour, end, Some(floor));
    assert!(matches!(out[1].observation, Observation::Indeterminate(())));
    assert!(matches!(out[2].observation, Observation::Complete(_)));
}

#[test]
fn r021_unreadable_event_time_cannot_support_a_counter_inside_a_closed_window() {
    let c = db();
    let t = moment() - TimeDelta::minutes(1);
    decision(&c, t, "deny");
    decision(&c, t, "deny");
    c.execute("UPDATE events SET received_at='unknown' WHERE seq=2", [])
        .unwrap();
    let v = read(&c);
    let chart = v.buckets.iter().map(|b| b.egress_blocked).sum::<u64>();
    assert_eq!(chart, 1);
    assert_eq!(
        v.egress_blocked, chart,
        "counter includes the unknown receipt alongside the one valid event"
    );
}
'''

if __name__ == '__main__':
    sys.exit(main())
