"""Offline branch tests against the checked-out AI-Guard Rust code: mesures.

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
DEPS_NEEDED = ['anyhow', 'chrono', 'hex', 'rusqlite', 'serde', 'serde_json', 'sha2', 'tempfile', 'tokio', 'uuid']
SPANS = {'src/relay.rs': [(12, 15), (19, 43), (76, 82), (161, 176)],
 'src/relay/retention.rs': [(7, 15), (24, 286)],
 'src/audit/relay.rs': [(209, 214), (421, 437)],
 'src/audit/relay/retention.rs': [(13, 152), (168, 265), (279, 287), (304, 378)],
 'src/control.rs': [(223, 254), (402, 408), (417, 450)],
 'src/control/supervision.rs': [(229, 239)],
 'src/audit/control.rs': [(1153, 1176), (1200, 1232)],
 'src/audit/kubernetes_session/effects.rs': [(29, 29), (35, 35), (147, 153), (721, 745)],
 'src/audit/kubernetes_session/replay.rs': [(362, 379)],
 'src/audit/kubernetes_session.rs': [(119, 123)],
 'src/audit/kubernetes_admission/replay.rs': [(47, 51), (304, 330)],
 'src/mysql_storage/kubernetes_session.rs': [(333, 345)],
 'src/model.rs': [(1, 2), (19, 61), (106, 205)],
 'src/audit.rs': [(561, 572), (1115, 1127)],
 'src/broker/writer_retirement.rs': [(15, 27)],
 'src/runner/broker/executor/retirement.rs': [(8, 117), (542, 547)],
 'src/broker/journal/types.rs': [(26, 57)]}
ADAPTERS = {'src/audit/control.rs': {1152: 'pub fn '
                                'current(db:&Connection,policy:&QuotaPolicyV1)->anyhow::Result<QuotaUsageV1>{let '
                                'version:i64=15;',
                          1199: 'pub fn '
                                'historical(db:&Connection,before_seq:i64,policy:&QuotaPolicyV1,workers_held:Option<(u32,u64,u64)>)->anyhow::Result<QuotaUsageV1>{',
                          1233: 'anyhow::bail!("this projection requires an explicit worker subtotal")}'},
 'src/mysql_storage/kubernetes_session.rs': {332: 'impl ReservationSummary {', 346: '}'},
 'src/audit/relay/retention.rs': {379: 'pub fn '
                                       'reason_for(p:&RelayRetentionPolicyV1,u:&Usage)->RelayRetryActionV1{own_retry_action(p,u)} '
                                       'pub fn '
                                       'dimension(l:RelayCapacityV1,t:RelayCapacityV1,n:u64)->Option<RelayCapacityDimensionV1>{exceeded(l,t,n)}'}}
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
    with tempfile.TemporaryDirectory(prefix="m338e-metrage-mesures-") as dirname:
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
#![allow(unused_imports, unused_variables, dead_code, private_interfaces)]
use anyhow::Context;
use chrono::TimeZone;
use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use uuid::Uuid;
mod model {
    include!("src/model.rs");
}
use model::{Event, StoredEvent};
include!("src/control.rs");
include!("src/control/supervision.rs");
include!("src/audit.rs");
include!("src/relay.rs");
#[path = "src/relay/retention.rs"]
mod policy;
use policy::*;
include!("src/audit/relay.rs");
mod metering {
    use super::*;
    include!("src/audit/relay/retention.rs");
}
use metering::*;
fn now() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2027, 1, 1, 12, 0, 0).unwrap()
}
fn database() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE relay_messages(id TEXT PRIMARY KEY,grant_id TEXT,received_at TEXT,metadata_json TEXT,body_bytes INTEGER,body TEXT);
 CREATE INDEX relay_messages_retained ON relay_messages(body_bytes) WHERE body IS NOT NULL;
 CREATE INDEX relay_messages_rate ON relay_messages(grant_id,received_at);").unwrap();
    c
}
fn mailbox(n: u32) -> RelayEndpointV1 {
    RelayEndpointV1 {
        worker_id: format!("batch-{n}"),
        attempt_id: format!("attempt-{n}"),
        generation: 1,
    }
}
fn add(
    c: &Connection,
    n: u32,
    queue: u32,
    lane: u32,
    expiry: i64,
    text: &str,
    ack: bool,
) -> RelayMessageMetadataV1 {
    let id = format!("item-{n:04}");
    let data = RelayMessageMetadataV1 {
        version: 1,
        message_id: id.clone(),
        grant_id: format!("group-{lane}"),
        source: mailbox(queue),
        destination: mailbox(20),
        channel: "deliveries".into(),
        created_at: canonical_time(now() - Duration::seconds(70)),
        expires_at: canonical_time(now() + Duration::seconds(expiry)),
        body_bytes: text.len() as u64,
        body_sha256: "a".repeat(64),
        acknowledged: ack,
        body_pruned: false,
    };
    c.execute(
        "INSERT INTO relay_messages VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            id,
            data.grant_id,
            data.created_at,
            serde_json::to_string(&data).unwrap(),
            text.len() as i64,
            text
        ],
    )
    .unwrap();
    data
}
fn cap(n: u64, b: u64) -> RelayCapacityV1 {
    RelayCapacityV1 {
        messages: n,
        bytes: b,
    }
}
fn small() -> RelayRetentionPolicyV1 {
    RelayRetentionPolicyV1 {
        version: 1,
        tenant: cap(4, 262144),
        sender: cap(2, 131072),
        grant: cap(1, 65536),
        automatic_prune_batch: 1,
        release_on_ack: false,
    }
}
fn status(r: &Retained, limit: u32, minimum: u64) -> RelayRetentionStatusV1 {
    r.status_filtered(&small(), now(), limit, |m| Ok(m.body_bytes >= minimum))
        .unwrap()
}
#[test]
fn current_expired_and_acknowledged_counts_are_subsets_not_additional_rows() {
    let c = database();
    let empty = Retained::load(&c).unwrap();
    let meta = status(&empty, 10, 0);
    assert_eq!(meta.tenant.retained, cap(0, 0));
    assert_eq!(meta.tenant.next_expiry_at, None);
    assert!(meta.senders.is_empty() && meta.prunable.is_empty());
    add(&c, 1, 1, 1, -1, "été", true);
    add(&c, 2, 1, 2, 0, "n", false);
    add(&c, 3, 2, 3, 2, "📚📚", false);
    add(&c, 4, 3, 4, 9, "hello", true);
    let retained = Retained::load(&c).unwrap();
    let all = status(&retained, 20, 0);
    assert_eq!(all.tenant.retained, cap(4, 19));
    assert_eq!(all.tenant.expired, cap(2, 6));
    assert_eq!(all.tenant.acknowledged, cap(2, 10));
    assert_eq!(
        all.tenant.next_expiry_at.as_deref(),
        Some("2027-01-01T11:59:59.000Z")
    );
    assert_eq!(
        (all.senders_total, all.grants_total, all.prunable_total),
        (3, 4, 2)
    );
    assert_eq!(
        all.senders
            .iter()
            .map(|x| x.retained.bytes)
            .collect::<Vec<_>>(),
        [8, 6, 5]
    );
    assert_eq!(
        all.prunable
            .iter()
            .map(|m| m.body_bytes)
            .collect::<Vec<_>>(),
        [5, 1]
    );
    assert_eq!(all.grants[0].retained.bytes, 8);
    let limited = status(&retained, 1, 0);
    assert_eq!(limited.tenant, all.tenant);
    assert_eq!((limited.prunable_total, limited.prunable.len()), (2, 1));
    assert_eq!(limited.senders.len(), 1);
    assert_eq!(limited.grants.len(), 1);
    let subset = status(&retained, 5, 6);
    assert_eq!(subset.tenant.retained, cap(1, 8));
    assert_eq!(subset.tenant.acknowledged, cap(0, 0));
    let raw = serde_json::to_vec(&all).unwrap();
    let back: RelayRetentionStatusV1 = serde_json::from_slice(&raw).unwrap();
    assert_eq!(back, all);
    c.execute(
        "UPDATE relay_messages SET body=NULL WHERE id='item-0001'",
        [],
    )
    .unwrap();
    assert_eq!(
        status(&Retained::load(&c).unwrap(), 2, 0).tenant.retained,
        cap(3, 14)
    );
}
#[test]
fn expired_queue_order_is_stable_under_ties_and_respects_the_batch_bound() {
    let c = database();
    add(&c, 2, 1, 1, -1, "b", false);
    add(&c, 1, 1, 1, -1, "a", false);
    add(&c, 3, 2, 2, -30, "c", false);
    add(&c, 4, 1, 1, 1, "d", false);
    let q = Retained::load(&c).unwrap();
    assert_eq!(
        q.release_order(&mailbox(1), now(), 2),
        ["item-0001", "item-0002"]
    );
    assert_eq!(
        q.release_order(&mailbox(1), now(), 4),
        ["item-0001", "item-0002", "item-0003"]
    );
    assert!(q.release_order(&mailbox(1), now(), 0).is_empty());
    let expired = q.usage(now(), |m| m.message_id != "item-0004");
    assert!(!expired.awaits_ack);
    let all = q.usage(now(), |_| true);
    assert!(all.awaits_ack);
    let later = q.usage(now() + Duration::seconds(1), |_| true);
    assert!(!later.awaits_ack);
    assert_eq!(later.retained, cap(4, 4));
}
#[test]
fn amount_limits_preserve_the_final_byte_and_do_not_wrap_oversized_totals() {
    let p = small();
    p.validate().unwrap();
    let max = RelayRetentionPolicyV1::default();
    max.validate().unwrap();
    for bad in [
        RelayRetentionPolicyV1 {
            version: 2,
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            automatic_prune_batch: 33,
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            tenant: cap(1025, 262144),
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            tenant: cap(4, 16 * 1024 * 1024 + 1),
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            sender: cap(0, 131072),
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            grant: cap(1, 65535),
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            grant: cap(3, 65536),
            ..p.clone()
        },
        RelayRetentionPolicyV1 {
            tenant: cap(3, 262144),
            ..p.clone()
        },
    ] {
        assert!(bad.validate().is_err());
    }
    assert_eq!(dimension(cap(2, 10), cap(1, 8), 2), None);
    assert_eq!(
        dimension(cap(2, 10), cap(1, 8), 3),
        Some(RelayCapacityDimensionV1::Bytes)
    );
    assert_eq!(
        dimension(cap(2, 10), cap(2, 8), 3),
        Some(RelayCapacityDimensionV1::Messages)
    );
    assert_eq!(
        dimension(cap(2, u64::MAX), cap(1, u64::MAX - 1), 2),
        Some(RelayCapacityDimensionV1::Bytes)
    );
}
#[test]
fn retry_guidance_changes_at_the_exact_expiry_or_acknowledgement_boundary() {
    let c = database();
    add(&c, 1, 1, 1, 1, "x", false);
    let q = Retained::load(&c).unwrap();
    let mut p = small();
    assert!(admit(&p, &q, &mailbox(1), "group-2", 1, now()).is_ok());
    let rejected = admit(&p, &q, &mailbox(1), "group-1", 1, now()).unwrap_err();
    let detail = rejected.downcast_ref::<RelayCapacityRefusalV1>().unwrap();
    assert_eq!(detail.dimension, RelayCapacityDimensionV1::Messages);
    assert_eq!(
        detail.next_release_at.as_deref(),
        Some("2027-01-01T12:00:01.000Z")
    );
    let before = q.usage(now(), |_| true);
    let after = q.usage(now() + Duration::seconds(1), |_| true);
    p.automatic_prune_batch = 0;
    assert_eq!(reason_for(&p, &before), RelayRetryActionV1::ContactOperator);
    p.release_on_ack = true;
    assert_eq!(
        reason_for(&p, &before),
        RelayRetryActionV1::RetryAfterRelease
    );
    assert_eq!(reason_for(&p, &after), RelayRetryActionV1::ContactOperator);
    add(&c, 2, 1, 2, 3, "x", true);
    let q = Retained::load(&c).unwrap();
    assert!(
        admit(&p, &q, &mailbox(1), "group-3", 1, now())
            .unwrap_err()
            .downcast_ref::<RelayCapacityRefusalV1>()
            .is_some()
    );
    add(&c, 3, 2, 3, 4, "x", true);
    add(&c, 4, 2, 4, 6, "x", true);
    let q = Retained::load(&c).unwrap();
    for n in [0, 1] {
        p.automatic_prune_batch = n;
        let failure = admit(&p, &q, &mailbox(3), "group-8", 1, now()).unwrap_err();
        let detail = failure
            .downcast_ref::<RelayTenantCapacityRefusalV1>()
            .unwrap();
        assert_eq!(
            detail.retry_action,
            if n == 0 {
                RelayRetryActionV1::ContactOperator
            } else {
                RelayRetryActionV1::RetryAfterRelease
            }
        );
    }
}
#[test]
fn sliding_window_counts_newest_minute_and_excludes_the_exact_lower_edge() {
    let c = database();
    for n in 1..=61 {
        let msg = add(&c, n, 1, 1, 900, "é", false);
        let t = if n == 1 {
            -60
        } else if n == 61 {
            1
        } else {
            0
        };
        c.execute(
            "UPDATE relay_messages SET received_at=?1 WHERE id=?2",
            params![canonical_time(now() + Duration::seconds(t)), msg.message_id],
        )
        .unwrap();
    }
    grant_rate_at(&c, "group-1", now()).unwrap();
    assert!(grant_rate_at(&c, "group-1", now() + Duration::seconds(1)).is_err());
    grant_rate_at(&c, "group-1", now() + Duration::seconds(60)).unwrap();
}
#[test]
fn impossible_stored_byte_counts_do_not_become_a_successful_empty_summary() {
    let c = database();
    add(&c, 1, 1, 1, 0, "a", false);
    c.execute("UPDATE relay_messages SET body_bytes=2", [])
        .unwrap();
    assert!(Retained::load(&c).is_err());
    c.execute(
        "UPDATE relay_messages SET body_bytes=1,metadata_json='{}'",
        [],
    )
    .unwrap();
    assert!(Retained::load(&c).is_err());
}
#[test]
fn canonical_decimal_counter_handles_u128_and_reports_overflow() {
    for n in [0, 1, 9007199254740993_u128, u64::MAX as u128, u128::MAX] {
        assert_eq!(counter(&n.to_string()).unwrap(), n);
    }
    for unknown in [
        "",
        "00",
        "099",
        "+1",
        "-1",
        "1.5",
        "2e3",
        "340282366920938463463374607431768211456",
        "9999999999999999999999999999999999999999",
    ] {
        assert!(counter(unknown).is_err());
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Resources {
    cpu_millis: u32,
    memory_mib: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Shape {
    create_id: String,
    resources: Resources,
}
impl Shape {
    fn reservation_id(&self) -> &str {
        &self.create_id
    }
    fn resources(&self) -> &Resources {
        &self.resources
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct State {
    quota_held: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Reservation {
    intent: Shape,
    state: State,
}
#[derive(Debug)]
enum Failure {
    QuotaExceeded,
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("quota")
    }
}
impl std::error::Error for Failure {}
mod kubernetes_admission {
    use super::*;
    type KubernetesCreateIntentV1 = Shape;
    type KubernetesCreateFailureV1 = Failure;
    #[derive(Deserialize)]
    struct Snapshot {
        quota_held: bool,
        intent: Shape,
    }
    #[derive(Deserialize)]
    struct Record {
        snapshot: Snapshot,
        intent: Shape,
    }
    fn record(e: &StoredEvent) -> anyhow::Result<Record> {
        Ok(serde_json::from_value(e.event.data.clone())?)
    }
    include!("src/audit/kubernetes_admission/replay.rs");
}
mod kubernetes_session {
    use super::*;
    type KubernetesSessionReservationIntentV2 = Shape;
    include!("src/audit/kubernetes_session.rs");
    pub mod effects {
        use super::*;
        #[derive(Deserialize)]
        struct Completion {
            settled: bool,
        }
        #[derive(Deserialize)]
        struct Proposal {
            reservation_id: String,
            post_state: Completion,
        }
        fn record(e: &Event) -> anyhow::Result<Proposal> {
            Ok(serde_json::from_value(e.data.clone())?)
        }
        include!("src/audit/kubernetes_session/effects.rs");
    }
    fn prefix(
        db: &Connection,
        before: i64,
    ) -> anyhow::Result<BTreeMap<String, (Reservation, i64)>> {
        let mut q =
            db.prepare("SELECT created, sample FROM synthetic_reservations WHERE created<?1")?;
        let mut entries = BTreeMap::new();
        for row in q.query_map([before], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })? {
            let (number, text) = row?;
            let snapshot: Reservation = serde_json::from_str(&text)?;
            entries.insert(snapshot.intent.create_id.clone(), (snapshot, number));
        }
        Ok(entries)
    }
    mod replay {
        use super::*;
        include!("src/audit/kubernetes_session/replay.rs");
    }
    pub fn held_usage_before(db: &Connection, before: i64) -> anyhow::Result<(u64, u64, u64)> {
        replay::held_usage_before(db, before)
    }
}
mod shared {
    use super::*;
    include!("src/audit/control.rs");
}
struct Effect {
    settled: bool,
}
struct Entry {
    snapshot: Reservation,
    effect_state: Effect,
    cpu_millis: u64,
    memory_bytes: u64,
}
struct ReservationSummary {
    reservations: BTreeMap<String, Entry>,
}
include!("src/mysql_storage/kubernetes_session.rs");
fn fresh() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(EVENTS_SCHEMA).unwrap();
    db.execute_batch("PRAGMA user_version=15;CREATE TABLE workers(cpu_millis INTEGER,memory_bytes INTEGER,quota_held INTEGER);CREATE TABLE kubernetes_creates(cpu_millis INTEGER,memory_bytes INTEGER,quota_held INTEGER);CREATE TABLE kubernetes_session_reservations(reservation_id TEXT,cpu_millis INTEGER,memory_bytes INTEGER,quota_held INTEGER);CREATE TABLE kubernetes_session_effect_states(reservation_id TEXT,settled INTEGER);CREATE TABLE synthetic_reservations(created INTEGER,sample TEXT);").unwrap();
    db
}
fn append(db: &Connection, kind: &str, data: Value) -> i64 {
    let mut e = Event::new(kind);
    e.data = data;
    db.execute("INSERT INTO events(id,received_at,kind,payload,hash,prev_hash) VALUES(?1,?2,?3,?4,'value','previous')",params![e.id,e.timestamp,e.kind,serde_json::to_string(&e).unwrap()]).unwrap();
    db.last_insert_rowid()
}
fn summarize(v: QuotaUsageV1) -> (u32, u64, u64) {
    (v.held_workers, v.held_cpu_millis, v.held_memory_bytes)
}
fn data(name: &str, cpu: u32, memory: u32) -> Shape {
    Shape {
        create_id: name.into(),
        resources: Resources {
            cpu_millis: cpu,
            memory_mib: memory,
        },
    }
}
#[test]
fn shared_usage_includes_each_held_source_only_once_and_releases_at_commit() {
    let db = fresh();
    let policy = QuotaPolicyV1::default();
    let worker = Some((1, 1000, 1_048_576));
    assert_eq!(summarize(shared::current(&db, &policy).unwrap()), (0, 0, 0));
    assert_eq!(
        summarize(shared::historical(&db, 1, &policy, Some((0, 0, 0))).unwrap()),
        (0, 0, 0)
    );
    assert!(shared::historical(&db, 0, &policy, worker).is_err());
    assert!(shared::historical(&db, 2, &policy, worker).is_err());
    append(&db, kubernetes_session::effects::GENESIS_KIND, json!({}));
    let create = data("job", 250, 2);
    append(
        &db,
        "control.kubernetes.create.started",
        json!({"intent":create,"snapshot":{"intent":create,"quota_held":true}}),
    );
    let ongoing = Reservation {
        intent: data("work", 500, 3),
        state: State { quota_held: true },
    };
    let closed = Reservation {
        intent: data("old", 300, 7),
        state: State { quota_held: false },
    };
    let seq = append(&db, "sample", json!({}));
    for r in [&ongoing, &closed] {
        db.execute(
            "INSERT INTO synthetic_reservations VALUES(?1,?2)",
            params![seq, serde_json::to_string(r).unwrap()],
        )
        .unwrap();
    }
    db.execute_batch("INSERT INTO workers VALUES(1000,1048576,1),(2000,777,0);INSERT INTO kubernetes_creates VALUES(250,2097152,1);INSERT INTO kubernetes_session_reservations VALUES('work',500,3145728,1),('old',300,7340032,0);").unwrap();
    let totals = |n| summarize(shared::historical(&db, n, &policy, worker).unwrap());
    assert_eq!(totals(2), (1, 1000, 1048576));
    assert_eq!(totals(3), (2, 1250, 3145728));
    assert_eq!(totals(4), (3, 1750, 6291456));
    assert_eq!(summarize(shared::current(&db, &policy).unwrap()), totals(4));
    let mut index = ReservationSummary {
        reservations: BTreeMap::new(),
    };
    for (rec, m) in [(ongoing, 3), (closed, 7)] {
        index.reservations.insert(
            rec.intent.create_id.clone(),
            Entry {
                cpu_millis: rec.intent.resources.cpu_millis.into(),
                memory_bytes: m * 1048576,
                snapshot: rec,
                effect_state: Effect { settled: false },
            },
        );
    }
    assert_eq!(index.active_quota_usage(), (1, 500, 3145728));
    let settled = append(
        &db,
        "control.kubernetes.session_effect.settled",
        json!({"reservation_id":"work","post_state":{"settled":true}}),
    );
    db.execute_batch("INSERT INTO kubernetes_session_effect_states VALUES('work',1)")
        .unwrap();
    index
        .reservations
        .get_mut("work")
        .unwrap()
        .effect_state
        .settled = true;
    assert_eq!(index.active_quota_usage(), (0, 0, 0));
    assert_eq!(totals(settled), (3, 1750, 6291456));
    assert_eq!(totals(settled + 1), (2, 1250, 3145728));
    assert_eq!(
        summarize(shared::current(&db, &policy).unwrap()),
        totals(settled + 1)
    );
    append(
        &db,
        "control.kubernetes.create.completed",
        json!({"intent":create,"snapshot":{"intent":create,"quota_held":false}}),
    );
    db.execute_batch("UPDATE kubernetes_creates SET quota_held=0")
        .unwrap();
    assert_eq!(totals(settled + 2), (1, 1000, 1048576));
    assert_eq!(
        summarize(shared::current(&db, &policy).unwrap()),
        totals(settled + 2)
    );
}
#[test]
fn quota_addition_reports_worker_count_cpu_and_memory_overflow_without_partial_values() {
    let db = fresh();
    let p = QuotaPolicyV1::default();
    let create = data("job", 2, 3);
    append(
        &db,
        "control.kubernetes.create.created",
        json!({"intent":create,"snapshot":{"intent":create,"quota_held":true}}),
    );
    for extra in [(u32::MAX, 0, 0), (0, u64::MAX, 0), (0, 0, u64::MAX)] {
        assert!(shared::historical(&db, 2, &p, Some(extra)).is_err());
    }
    db.execute_batch("INSERT INTO workers VALUES(10,9223372036854775807,1),(10,1,1)")
        .unwrap();
    assert!(shared::current(&db, &p).is_err());
}
mod retries {
    use super::VecDeque;
    use anyhow::{Context, Result, anyhow, ensure};
    use std::{cell::Cell, fmt, future::ready, time::Duration};
    include!("src/broker/journal/types.rs");
    include!("src/broker/writer_retirement.rs");
    struct RetirementContinuation<T>(T);
    include!("src/runner/broker/executor/retirement.rs");
    #[derive(Clone, Copy)]
    enum Choice {
        Ok,
        Busy,
        Refused,
        Unknown,
        Offline,
        AllGone,
    }
    fn sample(
        program: &[Choice],
        recoveries: &[Choice],
        bounds: &[i64],
    ) -> (
        std::result::Result<u64, RetryFailure<u64>>,
        usize,
        usize,
        usize,
    ) {
        let submit = Cell::new(0);
        let recover = Cell::new(0);
        let resume = Cell::new(0);
        let mut ops = VecDeque::from(program.to_owned());
        let mut forwards = VecDeque::from(recoveries.to_owned());
        let mut times = VecDeque::from(bounds.to_owned());
        let decide = |op: Choice, input| match op {
            Choice::Ok => Ok(input),
            Choice::Busy => Err(RetirementFailure::NotQueued {
                input,
                error: JournalError::Busy,
            }),
            Choice::Refused => Err(RetirementFailure::Refused {
                error: JournalError::Busy,
                continuation: RetirementContinuation(input),
            }),
            Choice::Unknown => Err(RetirementFailure::Unknown {
                error: JournalError::Interrupted,
            }),
            Choice::Offline => Err(RetirementFailure::NotQueued {
                input,
                error: JournalError::Io,
            }),
            Choice::AllGone => Err(RetirementFailure::Refused {
                error: JournalError::Io,
                continuation: RetirementContinuation(input),
            }),
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let ret = runtime.block_on(retry_retained(
            17_u64,
            |v| {
                submit.set(submit.get() + 1);
                ready(decide(ops.pop_front().unwrap(), v))
            },
            || match times.pop_front().unwrap_or(5) {
                n if n < 0 => Err(anyhow!("unavailable")),
                _n => Ok(Duration::from_millis(_n as u64)),
            },
            || {
                recover.set(recover.get() + 1);
                match forwards.pop_front().unwrap() {
                    Choice::Busy => Ok(None),
                    a => decide(a, 17).map(Some),
                }
            },
            |t| {
                resume.set(resume.get() + 1);
                ready(decide(Choice::Ok, t.0))
            },
        ));
        (ret, submit.get(), recover.get(), resume.get())
    }
    #[test]
    fn unavailable_writer_retries_only_an_unqueued_input_or_its_saved_continuation() {
        use Choice::*;
        for (program, expected) in [
            (vec![Ok], (1, 0, 0)),
            (vec![Busy, Ok], (2, 0, 0)),
            (vec![Refused], (1, 0, 1)),
            (vec![Unknown], (1, 2, 0)),
        ] {
            let (r, s, c, u) = sample(&program, &[Busy, Ok], &[]);
            assert_eq!(r.ok(), Some(17));
            assert_eq!((s, c, u), expected);
        }
        let (r, s, c, u) = sample(&[Unknown], &[Refused], &[]);
        assert_eq!(r.ok(), Some(17));
        assert_eq!((s, c, u), (1, 1, 1));
    }
    #[test]
    fn interrupted_submission_retains_the_original_or_returns_an_explicit_unknown_state() {
        use Choice::*;
        for (program, budget) in [
            (vec![Busy], vec![0]),
            (vec![Busy], vec![-1]),
            (vec![Busy], vec![5, 0]),
            (vec![Busy], vec![5, -1]),
            (vec![Offline], vec![5]),
        ] {
            let (r, _, _, _) = sample(&program, &[], &budget);
            assert!(matches!(r, Err(RetryFailure::Owned { input: 17, .. })));
        }
        for (program, recoveries, budget) in [
            (vec![Refused], vec![], vec![5, 0]),
            (vec![Refused], vec![], vec![5, 1, 0]),
            (vec![AllGone], vec![], vec![5]),
            (vec![Unknown], vec![Unknown], vec![5]),
            (vec![Unknown], vec![Busy], vec![5, 0]),
        ] {
            let (r, s, _, u) = sample(&program, &recoveries, &budget);
            assert!(matches!(r, Err(RetryFailure::Unknown(_))));
            assert_eq!((s, u), (1, 0));
        }
        assert!(terminal_retirement_remaining(tokio::time::Instant::now()).is_err());
        assert!(
            terminal_retirement_remaining(tokio::time::Instant::now() + Duration::from_secs(5))
                .unwrap()
                <= Duration::from_secs(5)
        );
    }
}
#[test]
fn duplicate_completion_in_the_usage_window_is_rejected_rather_than_subtracted_twice() {
    let db = fresh();
    let policy = QuotaPolicyV1::default();
    append(&db, kubernetes_session::effects::GENESIS_KIND, json!({}));
    let done = json!({"reservation_id":"operation","post_state":{"settled":true}});
    append(
        &db,
        "control.kubernetes.session_effect.settled",
        done.clone(),
    );
    let first = shared::historical(&db, 3, &policy, Some((1, 2, 3))).unwrap();
    assert_eq!(summarize(first), (1, 2, 3));
    append(&db, "control.kubernetes.session_effect.settled", done);
    assert!(shared::historical(&db, 4, &policy, Some((1, 2, 3))).is_err());
    let db = fresh();
    append(&db, kubernetes_session::effects::GENESIS_KIND, json!({}));
    append(
        &db,
        "control.kubernetes.session_effect.settled",
        json!({"reservation_id":"operation","post_state":{"settled":false}}),
    );
    assert!(shared::historical(&db, 3, &policy, Some((1, 2, 3))).is_err());
}
#[test]
fn retained_snapshot_rejects_a_quantity_that_does_not_match_the_row_total() {
    let c = database();
    add(&c, 1, 1, 1, 80, "ready", false);
    let shift: bool = c
        .execute("UPDATE relay_messages SET body_bytes=6", [])
        .is_ok();
    assert!(shift);
    assert!(Retained::load(&c).is_err());
    let c = database();
    c.execute_batch("BEGIN").unwrap();
    for i in 1..=1024 {
        add(&c, i, 1, 1, 80, "a", false);
    }
    c.execute_batch("COMMIT").unwrap();
    let loaded = Retained::load(&c).unwrap();
    assert_eq!(loaded.usage(now(), |_| true).retained, cap(1024, 1024));
    add(&c, 1025, 1, 1, 80, "a", false);
    assert!(Retained::load(&c).is_err());
}
'''

if __name__ == '__main__':
    sys.exit(main())
