"""Offline branch tests against the checked-out AI-Guard Rust code: usage.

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
DEPS_NEEDED = ['anyhow', 'chrono', 'hex', 'rusqlite', 'serde', 'serde_json', 'sha2', 'tempfile', 'uuid']
SPANS = {'src/model.rs': [(1, 2), (19, 61), (106, 205)],
 'src/control.rs': [(39, 49),
                    (55, 61),
                    (80, 84),
                    (104, 142),
                    (149, 169),
                    (176, 178),
                    (223, 361),
                    (371, 408),
                    (417, 471)],
 'src/audit/worker_admission.rs': [(16, 30), (148, 157)],
 'src/audit/worker_transition.rs': [(14, 104), (112, 635)],
 'src/audit/control.rs': [(78, 114),
                          (127, 248),
                          (1254, 1296),
                          (1443, 1528),
                          (1642, 1645),
                          (1652, 1663),
                          (1665, 1666),
                          (2051, 2076)],
 'src/broker_registry.rs': [(86, 92), (290, 299)],
 'src/broker_registry/owned_reservation.rs': [(371, 378)],
 'src/broker_registry/federation.rs': [(8, 41)],
 'src/identity/access.rs': [(327, 375)],
 'src/identity/summary.rs': [(50, 197), (226, 227)],
 'src/audit/human_workers.rs': [(424, 476), (482, 613)],
 'src/audit/human_summary.rs': [(18, 20), (55, 70), (250, 253), (281, 296), (347, 638)]}
ADAPTERS = {'src/audit/worker_transition.rs': {105: 'pub fn '
                                         'request_stamp(m:&WorkerMutationV1)->Result<String>{mutation_hash(m)}'},
 'src/audit/control.rs': {1442: 'impl Store {',
                          1529: '}',
                          1641: 'fn '
                                'page(tx:&Connection,cursor:Option<&str>,limit:u32)->Result<Vec<AllocationV1>>{'},
 'src/audit/human_workers.rs': {423: 'fn '
                                     'project_metadata(worker:WorkerV1,launch_broker:AuthorityBrokerAssociationV1,observation_broker:AuthorityBrokerAssociationV1)->Result<HumanWorkerItemV1>{'},
 'src/audit/human_summary.rs': {280: 'fn '
                                     'resources(rows:Vec<(String,i64)>)->Result<SummarySectionV1<SummaryResourcesV1>>{',
                                346: 'fn '
                                     'decisions(rows:Vec<(Option<String>,String)>)->Result<SummarySectionV1<SummaryDecisionsV1>>{'}}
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
    with tempfile.TemporaryDirectory(prefix="m338d-rust-usage-") as dirname:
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
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use uuid::Uuid;
mod model {
    include!("src/model.rs");
}
use model::{CommandSpec, Event, StoredEvent};
mod control {
    use super::*;
    include!("src/control.rs");
}
use control::*;
mod broker_registry {
    use super::*;
    include!("src/broker_registry.rs");
    include!("src/broker_registry/federation.rs");
    pub mod owned_reservation {
        use super::*;
        include!("src/broker_registry/owned_reservation.rs");
    }
    pub fn states_at(
        db: &Connection,
        _t: &str,
    ) -> Result<Vec<(String, BrokerStateV1, Option<String>)>> {
        let mut q = db.prepare("SELECT id,state,stamp FROM sample_brokers ORDER BY id")?;
        Ok(q.query_map([], |r| {
            Ok((
                r.get(0)?,
                serde_json::from_str(&r.get::<_, String>(1)?).unwrap(),
                r.get(2)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?)
    }
    pub mod federation {
        use super::*;
        pub fn association(
            db: &Connection,
            reference: Option<(&str, RuntimeKindV1)>,
            _t: &str,
            _all: bool,
        ) -> Result<AuthorityBrokerAssociationV1> {
            let (name, _) = reference.unwrap();
            let v: Option<String> = db
                .query_row(
                    "SELECT association FROM sample_groups WHERE name=?1",
                    [name],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(v.map(|raw| serde_json::from_str(&raw).unwrap())
                .unwrap_or_else(unknown_association))
        }
    }
}
use broker_registry::owned_reservation::OwnedSettlementEvidenceV1 as Evidence;
use broker_registry::*;
include!("src/identity/access.rs");
include!("src/identity/summary.rs");
include!("src/audit/worker_admission.rs");
mod transition {
    use super::*;
    include!("src/audit/worker_transition.rs");
}
use transition::*;
struct Store {
    unhealthy: AtomicBool,
}
mod projection {
    use super::*;
    include!("src/audit/control.rs");
    include!("src/audit/human_workers.rs");
    include!("src/audit/human_summary.rs");
    fn open(path: &PathForLedger) -> Connection {
        let db = Connection::open(path.0.path().join("ledger.sqlite")).unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,payload TEXT);CREATE TABLE IF NOT EXISTS sample_brokers(id TEXT,state TEXT,stamp TEXT);CREATE TABLE IF NOT EXISTS sample_groups(name TEXT,association TEXT);").unwrap();
        let already: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='workers')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        if !already {
            create_tables(&db).unwrap();
        }
        db
    }
    struct PathForLedger(tempfile::TempDir);
    fn persist(db: &mut Connection, seq: i64, r: &ControlRecord, admit: bool) -> Result<()> {
        let event = stored(seq);
        let store = Store {
            unhealthy: AtomicBool::new(false),
        };
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO events VALUES(?1,?2)",
            params![seq, serde_json::to_string(r)?],
        )?;
        store.write_control_projection(&tx, r, admit, &event, mutation_row(r, seq))?;
        tx.commit()?;
        assert!(!store.unhealthy.load(Ordering::Acquire));
        Ok(())
    }
    fn current(db: &Connection, w: &WorkerV1) -> WorkerV1 {
        let val: String = db
            .query_row(
                "SELECT snapshot_json FROM workers WHERE worker_id=?1",
                [&w.worker_id],
                |r| r.get(0),
            )
            .unwrap();
        serde_json::from_str(&val).unwrap()
    }
    fn table_count(db: &Connection, name: &str) -> i64 {
        db.query_row(&format!("SELECT count(*) FROM {name}"), [], |r| r.get(0))
            .unwrap()
    }
    fn read_ready<T>(v: SummarySectionV1<T>) -> T {
        if let SummarySectionV1::Ready { data, .. } = v {
            data
        } else {
            panic!("section unavailable")
        }
    }
    fn project(w: &WorkerV1) -> HumanWorkerItemV1 {
        project_metadata(w.clone(), unknown_association(), unknown_association()).unwrap()
    }
    fn client_accepts(page: &Value) -> bool {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let js = r#"import {readFileSync} from "node:fs";import {parseUsagePage} from "./front/src/admin-model.ts";import {parseHumanWorkerPage,HumanContractError} from "./front/src/human-model.ts";
const v=JSON.parse(readFileSync(0,'utf8'));
try {
 const out=v.source==='tenant_terminal_allocations'?parseUsagePage(v,{contextId:v.context_id,authorizationVersion:v.authorization_version}):parseHumanWorkerPage(v);
 process.stdout.write(JSON.stringify(out.items));
} catch (e){if(!(e instanceof HumanContractError))throw e;process.stdout.write("null");}"#;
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
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(page).unwrap())
            .unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success());
        let parsed: Value = serde_json::from_slice(&result.stdout).unwrap();
        if parsed.is_null() {
            return false;
        }
        assert_eq!(parsed, page["items"]);
        true
    }
    fn frame(items: Value, ledger: bool) -> Value {
        let mut v = json!({"version":1,"context_id":"c".repeat(64),"authorization_version":"a".repeat(64),"evaluated_at":SEEN,"source":"tenant_worker_broker_registry","has_more":false,"next_cursor":null,"read_receipt":{"request_id":id(11),"audit_event_id":id(12),"received_at":SEEN},"items":items});
        if ledger {
            v["source"] = json!("tenant_terminal_allocations");
            v["billable"] = json!(false);
            v["method_version"] = json!(1);
        } else {
            v["consistency"] = json!("snapshot_per_page");
            v["runtime_inventory"] = json!("unknown");
            v["registry_status"] = json!("available");
        }
        v
    }
    #[test]
    fn materialized_ledger_is_identical_after_restart_and_replaying_its_event_sequence() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let initial_worker = worker(12);
        let mut w = initial_worker.clone();
        persist(&mut db, 1, &initial(&w), true).unwrap();
        let mut actions = sequence(&w);
        actions.extend([
            observation(live(&w)),
            WorkerTransitionV1::Stop,
            observation(obs(&w)),
            WorkerTransitionV1::CleanupResult {
                removed: true,
                error: None,
            },
        ]);
        for (i, step) in actions.into_iter().enumerate() {
            let rec = record(&w, step);
            persist(&mut db, i as i64 + 2, &rec, false).unwrap();
            w = rec.worker.unwrap();
            assert_eq!(
                serde_json::to_value(current(&db, &w)).unwrap(),
                serde_json::to_value(&w).unwrap()
            );
        }
        assert_eq!(table_count(&db, "worker_allocations"), 1);
        assert_eq!(table_count(&db, "worker_observations"), 2);
        assert_eq!(table_count(&db, "worker_mutations"), 9);
        assert_eq!(table_count(&db, "worker_attempts"), 1);
        drop(db);
        let db = open(&root);
        let mut q = db
            .prepare("SELECT payload FROM events WHERE seq>1 ORDER BY seq")
            .unwrap();
        let mut expected = initial_worker;
        for raw in q.query_map([], |r| r.get::<_, String>(0)).unwrap() {
            let rec: ControlRecord = serde_json::from_str(&raw.unwrap()).unwrap();
            replay_record(&expected, &rec).unwrap();
            expected = rec.worker.unwrap();
        }
        let snapshot = current(&db, &w);
        assert_eq!(
            serde_json::to_value(&expected).unwrap(),
            serde_json::to_value(&snapshot).unwrap()
        );
        assert_eq!(snapshot.cleanup_removed, Some(true));
        let items = page(&db, None, 1).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].attempt_id, w.attempt.attempt_id);
        assert!(client_accepts(&frame(json!(items), true)));
        assert!(client_accepts(&frame(json!([project(&w)]), false)));
        let total = read_ready(usage(&db, Some(END), END).unwrap());
        assert_eq!(total.allocations, "1");
        assert_eq!(total.duration_ns, "1000000002");
        assert_eq!(
            total.memory_byte_nanoseconds,
            items[0].memory_byte_nanoseconds
        );
        assert_eq!(
            total.cpu_millicore_nanoseconds,
            items[0].cpu_millicore_nanoseconds
        );
        assert_eq!(
            read_ready(usage(&db, None, START).unwrap()).allocations,
            "0"
        );
    }
    #[test]
    fn stale_or_duplicate_writes_cannot_leave_a_partial_usage_record() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let start = started(5);
        persist(&mut db, 1, &initial(&start), true).unwrap();
        let mut m = mutation(&start, observation(obs(&start)));
        m.operation_id = start.admission_operation_id.clone();
        let conflict = build_record(start.clone(), &m, request_stamp(&m).unwrap()).unwrap();
        assert!(persist(&mut db, 2, &conflict, false).is_err());
        for t in ["worker_allocations", "worker_observations"] {
            assert_eq!(table_count(&db, t), 0);
        }
        assert_eq!(table_count(&db, "events"), 1);
        assert_eq!(table_count(&db, "worker_mutations"), 1);
        assert!(current(&db, &start).quota_held);
        let first = record(&start, observation(obs(&start)));
        persist(&mut db, 2, &first, false).unwrap();
        assert!(persist(&mut db, 3, &first, false).is_err());
        assert_eq!(table_count(&db, "worker_allocations"), 1);
        assert_eq!(table_count(&db, "worker_observations"), 1);
        assert_eq!(table_count(&db, "events"), 2);
        assert!(!current(&db, &start).quota_held);
        drop(db);
        let db = open(&root);
        assert_eq!(read_ready(usage(&db, None, SEEN).unwrap()).allocations, "1");
    }
    #[test]
    fn cursor_pagination_keeps_exact_decimal_allocations_after_competing_new_rows() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        for (idx, id) in [4, 2, 6].into_iter().enumerate() {
            let w = started(id);
            persist(&mut db, 2 * idx as i64 + 1, &initial(&w), true).unwrap();
            let r = record(&w, observation(obs(&w)));
            persist(&mut db, 2 * idx as i64 + 2, &r, false).unwrap();
        }
        let first = page(&db, None, 1).unwrap();
        assert_eq!(first[0].worker_id, id(2));
        let fourth = started(5);
        persist(&mut db, 7, &initial(&fourth), true).unwrap();
        persist(
            &mut db,
            8,
            &record(&fourth, observation(obs(&fourth))),
            false,
        )
        .unwrap();
        let next = page(&db, Some(&first[0].attempt_id), 100).unwrap();
        assert_eq!(
            next.iter().map(|x| x.worker_id.clone()).collect::<Vec<_>>(),
            [id(4), id(5), id(6)]
        );
        assert!(page(&db, Some(&next[2].attempt_id), 1).unwrap().is_empty());
        assert!(page(&db, None, 0).is_err());
        assert!(page(&db, None, 101).is_err());
        assert!(page(&db, Some("absent"), 1).is_err());
        assert_eq!(
            read_ready(usage(&db, None, END).unwrap()).duration_ns,
            "4000000008"
        );
        assert!(client_accepts(&frame(json!(next), true)));
    }
    #[test]
    fn human_wire_metadata_handles_utc_boundaries_nanos_extreme_exits_and_missing_dates() {
        let cases = [
            (None, "absent"),
            (Some("malformed"), "unknown"),
            (Some("1970-01-01T00:00:00Z"), "unknown"),
            (Some("1970-01-01T00:00:01Z"), "known"),
            (Some("9999-12-31T23:59:59-05:00"), "unknown"),
            (Some("2027-01-01T00:59:59.999999999+01:00"), "known"),
        ];
        let mut visible = vec![];
        for (n, (raw, status)) in cases.into_iter().enumerate() {
            let mut w = started(100 + n as u128);
            let mut sample = obs(&w);
            sample.started_at = raw.map(str::to_owned);
            sample.finished_at = raw.map(str::to_owned);
            sample.exit_code = Some(if n % 2 == 0 { i64::MIN } else { i64::MAX });
            w.last_observation = Some(sample);
            let item = project(&w);
            let v = serde_json::to_value(&item).unwrap();
            assert_eq!(v["last_observation"]["started_at_status"], status);
            if n == 2 {
                assert_eq!(v["last_observation"]["finished_at_status"], "known");
            }
            if n == 5 {
                assert_eq!(v["last_observation"]["started_at"], START);
            }
            visible.push(item);
        }
        let no_data = worker(16);
        visible.push(project(&no_data));
        assert!(client_accepts(&frame(json!(visible), false)));
        assert!(project_observed_time("missing").is_err());
        assert_eq!(
            project_observed_time("9999-12-31T23:59:59-05:00").unwrap(),
            (None, HumanWorkerTimeStatusV1::Unknown)
        );
    }
    #[test]
    fn invalid_human_worker_rows_are_rejected_before_render() {
        let w = started(18);
        let final_row = advance(&w, observation(obs(&w)));
        let good = serde_json::to_value(project(&final_row)).unwrap();
        for (path, bad) in [
            ("/revision", json!("0")),
            ("/revision", json!("9223372036854775808")),
            ("/revision", json!("01")),
            ("/memory_bytes", json!("0")),
            ("/memory_bytes", json!("107374182401")),
            ("/memory_bytes", json!("001")),
            ("/cpu_millis", json!(0)),
            ("/cpu_millis", json!(200001)),
            ("/pids_limit", json!(0)),
            ("/timeout_seconds", json!(0)),
            ("/timeout_seconds", json!(86401)),
            ("/session_provenance", json!("observed")),
            ("/last_observation/provenance", json!("declared")),
            ("/last_observation/observed_at_status", json!("absent")),
            ("/last_observation/started_at_status", json!("unknown")),
            ("/last_observation/finished_at", Value::Null),
            ("/last_observation/exit_code", json!("+01")),
            ("/last_observation/exit_code", json!("10000000000000000000")),
            ("/observed_started_at", json!("2026-12-31T23:59:59Z")),
        ] {
            let mut sample = good.clone();
            *sample.pointer_mut(path).unwrap() = bad;
            let row: HumanWorkerItemV1 = serde_json::from_value(sample).unwrap();
            assert!(validate_item(&row).is_err(), "{path}");
        }
    }
    #[test]
    fn empty_counters_are_distinct_from_truncated_windows_and_unknown_record_types() {
        let r = read_ready(resources(vec![]).unwrap());
        assert_eq!(r.by_kind.len(), 4);
        assert!(r.by_kind.values().all(|v| v == "0"));
        assert_eq!(
            read_ready(resources(vec![("session".into(), 9)]).unwrap()).by_kind["session"],
            "9"
        );
        assert!(resources(vec![("unexpected".into(), 1)]).is_err());
        assert!(resources(vec![("project".into(), -1)]).is_err());
        let mut rows = vec![(Some("allow".into()), END.into()); 20_000];
        rows[0] = (Some("review".into()), START.into());
        rows[1] = (Some("deny".into()), SEEN.into());
        let exact = read_ready(decisions(rows.clone()).unwrap());
        assert!(exact.complete);
        assert_eq!(exact.oldest_counted_at, None);
        assert_eq!(exact.by_outcome["allow"], "19998");
        assert_eq!(exact.by_outcome["review"], "1");
        rows.push((Some("deny".into()), START.into()));
        let over = read_ready(decisions(rows).unwrap());
        assert!(!over.complete);
        assert_eq!(over.by_outcome["deny"], "1");
        assert_eq!(over.oldest_counted_at.as_deref(), Some(START));
        assert!(decisions(vec![(Some("not_known".into()), START.into())]).is_err());
        let empty = read_ready(decisions(vec![(None, START.into())]).unwrap());
        assert!(empty.by_outcome.values().all(|x| x == "0"));
    }
    #[test]
    fn worker_dashboard_groups_preserve_all_totals_when_detail_is_truncated() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let empty = read_ready(worker_groups(&db, SEEN).unwrap());
        assert!(empty.groups.is_empty());
        assert_eq!(empty.quota_held, "0");
        assert!(empty.groups_complete);
        let assoc = AuthorityBrokerAssociationV1 {
            status: AuthorityBrokerStatusV1::Registered,
            broker: Some(FederationBrokerV1 {
                broker_id: id(89),
                current_incarnation_id: id(91),
                state: BrokerStateV1::Stale,
                grant_revision: "1".into(),
                heartbeat_revision: "3".into(),
                last_received_at: Some(START.into()),
                lease_expires_at: Some(END.into()),
            }),
            runtime_kind: Some(BrokerRuntimeKindV1::Docker),
            runtime_matches: Some(true),
            in_current_grant: Some(true),
        };
        db.execute(
            "INSERT INTO sample_groups VALUES(?1,?2)",
            params!["runtime-101", serde_json::to_string(&assoc).unwrap()],
        )
        .unwrap();
        for n in 1..=101 {
            let mut w = worker(n);
            w.launch.authority_id = format!("runtime-{n}");
            if n % 2 == 0 {
                w.state = WorkerStateV1::Cancelled;
                w.quota_held = false;
            }
            persist(&mut db, n as i64, &initial(&w), true).unwrap();
            if n == 100 {
                let before = read_ready(worker_groups(&db, SEEN).unwrap());
                assert!(before.groups_complete);
                assert_eq!(before.groups.len(), 100);
                assert_eq!(before.quota_held, "50");
            }
        }
        let groups = read_ready(worker_groups(&db, SEEN).unwrap());
        assert_eq!(groups.quota_held, "51");
        assert_eq!(groups.by_state["cancelled"], "50");
        assert_eq!(groups.by_state["reserved"], "51");
        assert_eq!(groups.runtime_inventory, "unknown");
        assert_eq!(groups.groups.len(), 100);
        assert!(!groups.groups_complete);
        let first = groups.groups.first().unwrap().broker.as_ref().unwrap();
        assert_eq!(first.broker_id, id(89));
        assert_eq!(first.state, "stale");
    }
    #[test]
    fn attention_orders_real_instants_and_counts_every_category_before_the_limit() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        for (i, state) in [
            BrokerStateV1::Unseen,
            BrokerStateV1::Expired,
            BrokerStateV1::ClockUncertain,
            BrokerStateV1::Current,
            BrokerStateV1::Stale,
            BrokerStateV1::Revoked,
        ]
        .into_iter()
        .enumerate()
        {
            let stamp = (i > 0).then_some("2027-01-01T01:00:00+01:00");
            db.execute(
                "INSERT INTO sample_brokers VALUES(?1,?2,?3)",
                params![
                    id(1000 + i as u128),
                    serde_json::to_string(&state).unwrap(),
                    stamp
                ],
            )
            .unwrap();
        }
        let report = read_ready(broker_states(&db, SEEN).unwrap());
        assert_eq!(report.by_state.len(), 6);
        assert!(report.by_state.values().all(|v| v == "1"));
        let reasons = read_ready(attention(&db, SEEN, false, true).unwrap());
        assert_eq!(reasons.items.len(), 5);
        assert_eq!(
            reasons.items.last().unwrap().kind,
            "broker_heartbeat_unseen"
        );
        assert!(!reasons.has_more);
        let none = read_ready(attention(&db, SEEN, false, false).unwrap());
        assert_eq!(none.items.len(), 0);
        for n in 1..=18 {
            let mut w = worker(n);
            w.state = WorkerStateV1::InDoubt;
            w.allocation_inconsistent = true;
            let mut observation = obs(&w);
            observation.oom_killed = Some(true);
            w.last_observation = Some(observation);
            persist(&mut db, n as i64, &initial(&w), true).unwrap();
        }
        let summary = read_ready(attention(&db, SEEN, true, true).unwrap());
        assert_eq!(summary.items.len(), 50);
        assert!(summary.has_more);
        assert_eq!(summary.by_kind["worker_in_doubt"], "18");
        assert_eq!(summary.by_kind["worker_oom_killed"], "18");
        assert_eq!(summary.by_kind["broker_lease_stale"], "1");
        assert_eq!(summary.items[0].subject_id, id(1));
        assert_eq!(summary.items[0].kind, "worker_allocation_inconsistent");
    }
    #[test]
    fn oversized_dashboard_never_replaces_unavailable_with_empty() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE workers(worker_id INTEGER PRIMARY KEY,snapshot_json TEXT);WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=100000) INSERT INTO workers SELECT i,'{}' FROM n").unwrap();
        assert!(matches!(
            worker_groups(&db, SEEN).unwrap(),
            SummarySectionV1::Unavailable {
                code: SummaryUnavailableV1::CapacityExceeded
            }
        ));
        assert!(matches!(
            attention(&db, SEEN, true, false).unwrap(),
            SummarySectionV1::Unavailable {
                code: SummaryUnavailableV1::CapacityExceeded
            }
        ));
        db.execute("DELETE FROM workers WHERE worker_id>1", [])
            .unwrap();
        assert!(worker_groups(&db, SEEN).is_err());
    }
    #[test]
    fn the_complete_owned_path_keeps_unknown_creation_in_doubt_until_settled() {
        use WorkerTransitionV1::*;
        let w = worker(30);
        let p = advance(&w, Prepare);
        let issued = advance(&p, CreateIssued);
        let u = advance(
            &issued,
            Unknown {
                reason: "interrupted".into(),
            },
        );
        assert!(enforce_owned_indoubt_guard(&w, &mutation(&w, Prepare)).is_ok());
        for op in [
            Prepare,
            CreateIssued,
            Created {
                inspection: inspection(&u),
            },
            StartClaim { emitter_id: id(90) },
            Stop,
            CancelReserved,
            CleanupResult {
                removed: true,
                error: None,
            },
        ] {
            assert!(enforce_owned_indoubt_guard(&u, &mutation(&u, op)).is_err());
        }
        let w = started(31);
        let u = advance(
            &w,
            Unknown {
                reason: "interrupted".into(),
            },
        );
        assert!(enforce_owned_indoubt_guard(&u, &mutation(&u, observation(live(&u)))).is_err());
        for op in [
            observation(obs(&u)),
            Stop,
            Unknown {
                reason: "still interrupted".into(),
            },
        ] {
            assert!(enforce_owned_indoubt_guard(&u, &mutation(&u, op)).is_ok());
        }
    }
    #[test]
    fn rd015_an_unconfirmed_followup_can_not_erase_a_durable_cleanup_confirmation() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let w = started(11);
        persist(&mut db, 1, &initial(&w), true).unwrap();
        let exit = record(&w, observation(obs(&w)));
        persist(&mut db, 2, &exit, false).unwrap();
        let success = record(
            exit.worker.as_ref().unwrap(),
            WorkerTransitionV1::CleanupResult {
                removed: true,
                error: None,
            },
        );
        persist(&mut db, 3, &success, false).unwrap();
        let confirmed = current(&db, &w);
        assert_eq!(confirmed.cleanup_removed, Some(true));
        let later = mutation(
            &confirmed,
            WorkerTransitionV1::CleanupResult {
                removed: false,
                error: Some("unavailable".into()),
            },
        );
        if enforce_owned_indoubt_guard(&confirmed, &later).is_ok() {
            if let Ok(rec) = build_record(confirmed.clone(), &later, request_stamp(&later).unwrap())
            {
                replay_record(&confirmed, &rec).unwrap();
                persist(&mut db, 4, &rec, false).unwrap();
            }
        }
        drop(db);
        let db = open(&root);
        let after = current(&db, &w);
        assert_eq!(table_count(&db, "worker_allocations"), 1);
        assert!(!after.quota_held);
        assert_eq!(
            project(&after).cleanup_removed,
            Some(true),
            "terminal cleanup success replaced after a later unsuccessful attempt and reopening"
        );
    }
    #[test]
    fn a_rejected_settlement_does_not_change_the_durable_parent() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let w = worker(47);
        persist(&mut db, 1, &initial(&w), true).unwrap();
        let mut candidate = current(&db, &w);
        assert!(settle_unclaimed(&mut candidate, Evidence::Removed).is_err());
        let persisted = current(&db, &w);
        assert_eq!(persisted.state, WorkerStateV1::Reserved);
        assert!(persisted.quota_held);
        assert_eq!(table_count(&db, "worker_mutations"), 1);
    }
    #[test]
    fn cross_runtime_status_edges_round_trip_without_a_fake_epoch() {
        for (start, end) in [
            (
                "2016-12-31T23:59:60.000000000Z",
                "2017-01-01T00:00:00.000000000Z",
            ),
            (
                "9999-12-31T23:59:59-05:00",
                "9999-12-31T23:59:59.000000500-05:00",
            ),
        ] {
            let w = started(73);
            let mut reply = obs(&w);
            reply.started_at = Some(start.into());
            reply.finished_at = Some(end.into());
            let r = record(&w, observation(reply));
            let row = r.worker.unwrap();
            let a = r.allocation.unwrap();
            assert!(client_accepts(&frame(json!([a]), true)));
            let dto = project(&row);
            assert!(client_accepts(&frame(json!([dto]), false)));
        }
        let w = started(74);
        let snapshot = advance(&w, observation(live(&w)));
        let mut details = project(&snapshot);
        assert!(
            details
                .last_observation
                .as_ref()
                .unwrap()
                .exit_code
                .is_none()
        );
        assert!(client_accepts(&frame(json!([details]), false)));
    }
    #[test]
    fn display_counts_cover_registered_and_unassigned_workers_with_zero_issues() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let w = worker(80);
        persist(&mut db, 1, &initial(&w), true).unwrap();
        let a = read_ready(attention(&db, SEEN, true, false).unwrap());
        assert!(a.items.is_empty());
        assert!(a.by_kind.is_empty());
        let p = read_ready(worker_groups(&db, SEEN).unwrap());
        assert_eq!(p.by_state["reserved"], "1");
        assert_eq!(p.groups[0].association, "unregistered");
        let mut denied = initial(&worker(81));
        denied.worker = None;
        denied.refusal = Some(AdmissionRefusalV1::Quota);
        persist(&mut db, 2, &denied, true).unwrap();
        assert_eq!(table_count(&db, "workers"), 1);
        assert_eq!(table_count(&db, "worker_mutations"), 2);
    }
    #[test]
    fn report_error_on_unknown_allocation_class_or_amount_instead_of_a_partial_usage_total() {
        let root = PathForLedger(tempfile::tempdir().unwrap());
        let mut db = open(&root);
        let w = started(91);
        persist(&mut db, 1, &initial(&w), true).unwrap();
        let finished = record(&w, observation(obs(&w)));
        persist(&mut db, 2, &finished, false).unwrap();
        for (key, bad) in [
            ("billable", json!(true)),
            ("method_version", json!(2)),
            ("cpu_millicore_nanoseconds", json!("1.5")),
            ("duration_ns", json!("-1")),
        ] {
            let mut row = serde_json::to_value(finished.allocation.clone().unwrap()).unwrap();
            row[key] = bad;
            db.execute(
                "UPDATE worker_allocations SET payload_json=?1",
                [row.to_string()],
            )
            .unwrap();
            assert!(usage(&db, None, SEEN).is_err());
        }
        let ex = Connection::open_in_memory().unwrap();
        ex.execute_batch("CREATE TABLE worker_allocations(payload_json TEXT);WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=100000) INSERT INTO worker_allocations SELECT '{}' FROM n").unwrap();
        assert!(matches!(
            usage(&ex, None, SEEN).unwrap(),
            SummarySectionV1::Unavailable {
                code: SummaryUnavailableV1::CapacityExceeded
            }
        ));
    }
}
fn id(n: u128) -> String {
    Uuid::from_u128(n).to_string()
}
fn digest() -> String {
    "a".repeat(64)
}
fn unknown_association() -> AuthorityBrokerAssociationV1 {
    AuthorityBrokerAssociationV1 {
        status: AuthorityBrokerStatusV1::Unregistered,
        broker: None,
        runtime_kind: None,
        runtime_matches: None,
        in_current_grant: None,
    }
}
fn worker(n: u128) -> WorkerV1 {
    WorkerV1 {
        worker_id: id(n),
        admission_operation_id: id(n + 1000),
        request_id: id(n + 2000),
        receipt: DecisionReceiptV1 {
            version: 1,
            request_id: id(n + 2000),
            request_hash: digest(),
            phase: DecisionPhaseV1::Initial,
            audit_seq: 1,
            audit_hash: digest(),
        },
        launch: LaunchSpecV1 {
            version: 1,
            session_id: id(n + 3000),
            command: CommandSpec {
                argv: vec!["sample".into()],
                cwd: "workspace".into(),
            },
            profile: "demo".into(),
            runtime_kind: RuntimeKindV1::Docker,
            authority_id: "demo-runtime".into(),
            image_ref: "sample:r1".into(),
            image_id: format!("sha256:{}", digest()),
            network: NetworkV1::None,
            cpu_millis: 1250,
            memory_bytes: 268_435_456,
            pids_limit: 128,
            timeout_seconds: 3600,
            security_preset: SecurityPresetV1::FixedSandboxV2,
            restart_policy: RestartPolicyV1::No,
            workspace_manifest_digest: digest(),
            workspace_import_policy_version: 1,
            provider: "sample".into(),
            capture_output: false,
            credential_binding_id: None,
            credential_names: vec![],
            egress: None,
        },
        spec_hash: digest(),
        policy_hash: digest(),
        state: WorkerStateV1::Reserved,
        quota_held: true,
        revision: 1,
        attempt: WorkerAttemptV1 {
            attempt_id: id(n + 4000),
            stable_name: format!("worker-{n}"),
            volume_name: format!("volume-{n}"),
            container_id: None,
            created_inspection: None,
            create_operation_id: None,
            start_operation_id: None,
            start_emitter_id: None,
        },
        observed_started_at: None,
        allocation_inconsistent: false,
        last_observation: None,
        unknown_reason: None,
        cleanup_removed: None,
        cleanup_error: None,
    }
}
fn inspection(w: &WorkerV1) -> RuntimeInspectionV1 {
    RuntimeInspectionV1 {
        authority_id: w.launch.authority_id.clone(),
        runtime_kind: w.launch.runtime_kind,
        container_id: format!("{:064x}", Uuid::parse_str(&w.worker_id).unwrap().as_u128()),
        stable_name: w.attempt.stable_name.clone(),
        volume_name: w.attempt.volume_name.clone(),
        image_id: w.launch.image_id.clone(),
        spec_hash: w.spec_hash.clone(),
        cpu_millis: w.launch.cpu_millis,
        memory_bytes: w.launch.memory_bytes,
        pids_limit: w.launch.pids_limit,
        network: w.launch.network,
        security_preset: w.launch.security_preset,
        restart_policy: w.launch.restart_policy,
    }
}
const START: &str = "2026-12-31T23:59:59.999999999Z";
const END: &str = "2027-01-01T00:00:01.000000001Z";
const SEEN: &str = "2027-01-01T00:00:02Z";
fn obs(w: &WorkerV1) -> RuntimeObservationV1 {
    RuntimeObservationV1 {
        inspection: inspection(w),
        observed_at: SEEN.into(),
        status: RuntimeStatusV1::Exited,
        running: Some(false),
        started_at: Some(START.into()),
        finished_at: Some(END.into()),
        exit_code: Some(0),
        oom_killed: Some(false),
        restart_count: Some(0),
    }
}
fn live(w: &WorkerV1) -> RuntimeObservationV1 {
    RuntimeObservationV1 {
        status: RuntimeStatusV1::Running,
        running: Some(true),
        finished_at: None,
        exit_code: None,
        ..obs(w)
    }
}
fn observation(incoming: RuntimeObservationV1) -> WorkerTransitionV1 {
    WorkerTransitionV1::Observe {
        observation: incoming,
    }
}
fn mutation(w: &WorkerV1, step: WorkerTransitionV1) -> WorkerMutationV1 {
    let index = Uuid::parse_str(&w.worker_id).unwrap().as_u128();
    WorkerMutationV1 {
        operation_id: id(1_000_000 + index * 100 + w.revision as u128),
        version: 1,
        worker_id: w.worker_id.clone(),
        attempt_id: w.attempt.attempt_id.clone(),
        expected_revision: w.revision,
        transition: step,
    }
}
fn record(w: &WorkerV1, step: WorkerTransitionV1) -> ControlRecord {
    let intent = mutation(w, step);
    let expected = expected_worker_transition(w, &intent).unwrap();
    let output = build_record(w.clone(), &intent, request_stamp(&intent).unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(expected).unwrap(),
        serde_json::to_value(output.worker.as_ref().unwrap()).unwrap()
    );
    replay_record(w, &output).unwrap();
    output
}
fn advance(w: &WorkerV1, step: WorkerTransitionV1) -> WorkerV1 {
    record(w, step).worker.unwrap()
}
fn sequence(w: &WorkerV1) -> Vec<WorkerTransitionV1> {
    use WorkerTransitionV1::*;
    vec![
        Prepare,
        CreateIssued,
        Created {
            inspection: inspection(w),
        },
        StartClaim {
            emitter_id: id(6000),
        },
    ]
}
fn started(n: u128) -> WorkerV1 {
    let mut w = worker(n);
    for step in sequence(&w) {
        w = advance(&w, step);
    }
    w
}
fn stored(seq: i64) -> StoredEvent {
    StoredEvent {
        seq,
        received_at: SEEN.into(),
        prev_hash: digest(),
        hash: digest(),
        event: Event::new("control.worker.transition"),
    }
}
fn initial(w: &WorkerV1) -> ControlRecord {
    ControlRecord {
        version: 1,
        operation_id: w.admission_operation_id.clone(),
        action: "admit".into(),
        worker: Some(w.clone()),
        snapshot_hash: None,
        input_hash: digest(),
        observation: None,
        allocation: None,
        admission_policy: None,
        refusal: None,
        previous_revision: None,
    }
}
#[test]
fn running_stop_and_terminal_measurements_preserve_exact_nanoseconds_across_midnight() {
    let mut w = started(1);
    assert_eq!(w.state, WorkerStateV1::StartIssued);
    w = advance(&w, observation(live(&w)));
    assert_eq!(w.state, WorkerStateV1::Running);
    assert!(w.quota_held);
    assert_eq!(w.observed_started_at.as_deref(), Some(START));
    w = advance(&w, WorkerTransitionV1::Stop);
    w = advance(&w, observation(live(&w)));
    assert_eq!(w.state, WorkerStateV1::Stopping);
    let r = record(&w, observation(obs(&w)));
    let done = r.worker.unwrap();
    let a = r.allocation.unwrap();
    assert_eq!(done.state, WorkerStateV1::Terminal);
    assert!(!done.quota_held);
    assert_eq!(done.revision, 9);
    assert_eq!(done.unknown_reason, None);
    assert_eq!(a.duration_ns, "1000000002");
    assert_eq!(a.started_at, START);
    assert_eq!(a.finished_at, END);
    assert_eq!(a.cpu_millicore_nanoseconds, "1250000002500");
    assert_eq!(a.memory_byte_nanoseconds, "268435456536870912");
    assert_eq!(a.method_version, 1);
    assert!(!a.billable);
    assert_eq!(a.source.provenance, AllocationProvenanceV1::Observed);
    assert_eq!(a.attempt_id, w.attempt.attempt_id);
    assert_eq!(a.worker_id, w.worker_id);
    assert_eq!(a.terminal_observation_id, r.operation_id);
    assert!(apply(done.clone(), &mutation(&done, observation(obs(&done)))).is_err());
}
#[test]
fn low_level_transition_sequencing_prevents_a_second_create_in_the_same_attempt() {
    use WorkerTransitionV1::*;
    let w = worker(1);
    let uncertain = advance(
        &w,
        Unknown {
            reason: "interrupted".into(),
        },
    );
    let p = advance(&uncertain, Prepare);
    assert_eq!(p.state, WorkerStateV1::Preparing);
    assert!(p.unknown_reason.is_none());
    let issued = advance(&p, CreateIssued);
    assert!(apply(issued.clone(), &mutation(&issued, CreateIssued)).is_err());
    let uncertain = advance(
        &issued,
        Unknown {
            reason: "retry".into(),
        },
    );
    assert!(apply(uncertain.clone(), &mutation(&uncertain, Prepare)).is_err());
    let ready = advance(
        &uncertain,
        Created {
            inspection: inspection(&uncertain),
        },
    );
    assert_eq!(ready.state, WorkerStateV1::Created);
    assert!(!ready.allocation_inconsistent);
    assert!(
        apply(
            ready.clone(),
            &mutation(
                &ready,
                Created {
                    inspection: inspection(&ready)
                }
            )
        )
        .is_err()
    );
    let m = mutation(
        &ready,
        StartClaim {
            emitter_id: id(6000),
        },
    );
    let stamp = request_stamp(&m).unwrap();
    let r = build_record(ready.clone(), &m, stamp.clone()).unwrap();
    let e = stored(7);
    let first = committed_result(&e, &r).unwrap();
    let retry = replay(&m, &stamp, &r, &e).unwrap();
    assert_eq!(first.disposition, Some(ClaimDispositionV1::EmitOnce));
    assert_eq!(retry.disposition, Some(ClaimDispositionV1::AlreadyConsumed));
    assert_eq!(first.receipt, retry.receipt);
    assert_eq!(retry.worker.state, WorkerStateV1::StartIssued);
    assert!(apply(first.worker.clone(), &m).is_err());
    let mut other = m.clone();
    other.transition = Stop;
    assert!(replay(&other, &request_stamp(&other).unwrap(), &r, &e).is_err());
}
#[test]
fn terminal_observation_rejects_reversed_intervals_without_losing_the_existing_start() {
    let w = started(2);
    let mut o = obs(&w);
    o.finished_at = Some("2026-12-30T00:00:00Z".into());
    let r = record(&w, observation(o));
    assert!(r.allocation.is_none());
    let waiting = r.worker.unwrap();
    assert!(waiting.quota_held);
    assert_eq!(waiting.state, WorkerStateV1::InDoubt);
    assert_eq!(waiting.observed_started_at.as_deref(), Some(START));
    let mut final_row = obs(&waiting);
    final_row.started_at = Some("2027-01-01T00:59:59.999999999+01:00".into());
    let r = record(&waiting, observation(final_row));
    assert_eq!(r.allocation.unwrap().duration_ns, "1000000002");
    assert!(!r.worker.unwrap().quota_held);
}
#[test]
fn missing_or_partial_observations_keep_the_quota_and_do_not_create_a_zero_cost_row() {
    let w = started(3);
    let baseline = obs(&w);
    let invalids = [
        RuntimeObservationV1 {
            running: None,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            status: RuntimeStatusV1::Running,
            running: Some(false),
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            status: RuntimeStatusV1::Unknown,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            status: RuntimeStatusV1::Created,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            finished_at: None,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            finished_at: Some("missing".into()),
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            started_at: None,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            started_at: Some("invalid".into()),
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            started_at: Some("1970-01-01T00:00:00Z".into()),
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            exit_code: None,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            restart_count: None,
            ..baseline.clone()
        },
        RuntimeObservationV1 {
            finished_at: Some("9999-12-31T23:59:59Z".into()),
            ..baseline.clone()
        },
    ];
    for o in invalids {
        let r = record(&w, observation(o.clone()));
        assert!(r.allocation.is_none());
        assert_eq!(r.observation, Some(o));
        let after = r.worker.unwrap();
        assert_eq!(after.state, WorkerStateV1::InDoubt);
        assert!(after.quota_held);
        assert!(after.unknown_reason.is_some());
    }
    let mut dead = baseline.clone();
    dead.status = RuntimeStatusV1::Dead;
    dead.finished_at = dead.started_at.clone();
    let known = record(&w, observation(dead));
    assert_eq!(known.allocation.unwrap().duration_ns, "0");
    assert!(!known.worker.unwrap().quota_held);
    let before_claim = sequence(&worker(4))
        .into_iter()
        .take(3)
        .fold(worker(4), |w, s| advance(&w, s));
    let unseen = record(&before_claim, observation(obs(&before_claim)));
    assert!(unseen.allocation.is_none());
    assert!(unseen.worker.unwrap().quota_held);
}
#[test]
fn observed_restart_or_changed_start_latches_the_gap_until_reconciliation() {
    let w = started(1);
    let running = advance(&w, observation(live(&w)));
    for altered in [
        RuntimeObservationV1 {
            restart_count: Some(1),
            ..obs(&running)
        },
        RuntimeObservationV1 {
            started_at: Some("2026-12-30T00:00:00Z".into()),
            ..obs(&running)
        },
    ] {
        let unknown = advance(&running, observation(altered));
        assert!(unknown.allocation_inconsistent);
        assert!(unknown.quota_held);
        let retry = record(&unknown, observation(obs(&unknown)));
        assert!(retry.allocation.is_none());
        let mut candidate = retry.worker.unwrap();
        assert!(candidate.quota_held);
        assert_eq!(candidate.state, WorkerStateV1::InDoubt);
        settle_indoubt_operator(&mut candidate, Evidence::Absent).unwrap();
        assert_eq!(candidate.state, WorkerStateV1::Cancelled);
        assert!(!candidate.quota_held);
    }
}
#[test]
fn ordinal_replay_uses_the_previous_revision_and_never_charges_a_different_attempt() {
    let w = started(1);
    let action = observation(obs(&w));
    let ok = mutation(&w, action.clone());
    let r = record(&w, action);
    let done = r.worker.clone().unwrap();
    for candidate in [
        WorkerMutationV1 {
            worker_id: id(5),
            ..ok.clone()
        },
        WorkerMutationV1 {
            attempt_id: id(4002),
            ..ok.clone()
        },
        WorkerMutationV1 {
            expected_revision: ok.expected_revision - 1,
            ..ok.clone()
        },
    ] {
        assert!(apply(w.clone(), &candidate).is_err());
    }
    for bad in [
        WorkerMutationV1 {
            version: 2,
            ..ok.clone()
        },
        WorkerMutationV1 {
            expected_revision: 0,
            ..ok.clone()
        },
        WorkerMutationV1 {
            operation_id: "missing".into(),
            ..ok.clone()
        },
    ] {
        assert!(expected_worker_transition(&w, &bad).is_err());
    }
    assert!(replay_record(&done, &r).is_err());
    let mut mismatched = r.clone();
    mismatched.allocation = None;
    assert!(replay_record(&w, &mismatched).is_err());
    let mut missing = r.clone();
    missing.observation = None;
    assert!(replay_record(&w, &missing).is_err());
    let mut bad_state = r.clone();
    bad_state.worker.as_mut().unwrap().state = WorkerStateV1::InDoubt;
    assert!(replay_record(&w, &bad_state).is_err());
}
#[test]
fn quota_release_before_start_has_two_distinct_cancellation_paths() {
    use WorkerTransitionV1::*;
    let r = worker(6);
    let v = advance(&r, CancelReserved);
    assert_eq!(v.state, WorkerStateV1::Cancelled);
    assert!(!v.quota_held);
    for step in [
        Prepare,
        CreateIssued,
        CancelReserved,
        Stop,
        Unknown {
            reason: "closed".into(),
        },
        observation(obs(&v)),
    ] {
        assert!(apply(v.clone(), &mutation(&v, step)).is_err());
    }
    let mut u = r.clone();
    settle_unclaimed(&mut u, Evidence::Absent).unwrap();
    assert_eq!(u.revision, r.revision + 1);
    assert_eq!(u.state, v.state);
    assert!(!u.quota_held);
    let mut closed = initial(&u);
    closed.action = OWNED_SETTLEMENT_ACTION.into();
    closed.previous_revision = Some(r.revision);
    replay_record(&r, &closed).unwrap();
    let mut ready = advance(&advance(&r, Prepare), CreateIssued);
    settle_unclaimed(&mut ready, Evidence::Removed).unwrap();
    assert!(!ready.quota_held);
    let mut active = started(7);
    assert!(settle_unclaimed(&mut active, Evidence::Removed).is_err());
    assert!(settle_indoubt_operator(&mut active, Evidence::Absent).is_err());
    let original = advance(
        &active,
        Unknown {
            reason: "offline".into(),
        },
    );
    let mut later = original.clone();
    settle_indoubt_operator(&mut later, Evidence::Removed).unwrap();
    let mut saved = initial(&later);
    saved.action = OWNED_INDOUBT_SETTLEMENT_ACTION.into();
    saved.previous_revision = Some(original.revision);
    replay_record(&original, &saved).unwrap();
}
#[test]
fn cleanup_outcomes_are_exclusive_and_retryable_after_an_interruption() {
    let w = started(8);
    let terminal = advance(&w, observation(obs(&w)));
    for (removed, error) in [
        (true, Some("problem".into())),
        (false, None),
        (false, Some("".into())),
    ] {
        let m = mutation(
            &terminal,
            WorkerTransitionV1::CleanupResult { removed, error },
        );
        assert!(apply(terminal.clone(), &m).is_err());
    }
    let failed = advance(
        &terminal,
        WorkerTransitionV1::CleanupResult {
            removed: false,
            error: Some("not ready".into()),
        },
    );
    assert_eq!(failed.cleanup_removed, Some(false));
    assert_eq!(failed.cleanup_error.as_deref(), Some("not ready"));
    assert!(!failed.quota_held);
    let fixed = advance(
        &failed,
        WorkerTransitionV1::CleanupResult {
            removed: true,
            error: None,
        },
    );
    assert_eq!(fixed.cleanup_removed, Some(true));
    assert!(fixed.cleanup_error.is_none());
    assert!(!fixed.quota_held);
}
#[test]
fn allocation_uses_runtime_timestamps_even_if_the_observer_clock_is_behind() {
    for at in [
        "2026-12-31T23:59:58Z",
        "2027-01-01T00:00:00Z",
        "2027-01-01T00:01:00Z",
    ] {
        let w = started(10);
        let mut o = obs(&w);
        o.observed_at = at.into();
        let row = record(&w, observation(o));
        let next = row.worker.unwrap();
        let a = row.allocation.unwrap();
        assert!(!next.quota_held);
        assert_eq!(next.state, WorkerStateV1::Terminal);
        assert_eq!(a.started_at, START);
        assert_eq!(a.finished_at, END);
        assert_eq!(a.duration_ns, "1000000002");
        assert_eq!(next.last_observation.unwrap().observed_at, at);
    }
}
#[test]
fn changed_runtime_resource_reports_remain_unaccounted_until_reconciliation() {
    let w = started(4);
    let automatic = obs(&w);
    for (field, new_value) in [
        ("stable_name", json!("other")),
        ("volume_name", json!("att")),
        ("image_id", json!(format!("sha256:{}", "b".repeat(64)))),
        ("cpu_millis", json!(1000)),
        ("memory_bytes", json!(500_000_000)),
        ("pids_limit", json!(17)),
        ("runtime_kind", json!("podman")),
    ] {
        let mut v = serde_json::to_value(&automatic).unwrap();
        v["inspection"][field] = new_value;
        let observation_row: RuntimeObservationV1 = serde_json::from_value(v).unwrap();
        assert!(matches!(
            classify_observation(&w, &observation_row),
            ObservationClass::Unknown(_)
        ));
        let receipt = record(&w, observation(observation_row));
        let waiting = receipt.worker.unwrap();
        assert!(receipt.allocation.is_none());
        assert!(waiting.quota_held);
        assert!(waiting.allocation_inconsistent);
        let later = record(&waiting, observation(automatic.clone()));
        assert!(later.allocation.is_none());
        assert_eq!(later.worker.unwrap().state, WorkerStateV1::InDoubt);
    }
    let mut modified = w.clone();
    modified.observed_started_at = Some("2026-12-31T23:58:00Z".into());
    assert!(matches!(
        classify_observation(&modified, &automatic),
        ObservationClass::Unknown("runtime start time changed")
    ));
    modified.observed_started_at = Some("1970-01-01T00:00:00Z".into());
    assert!(matches!(
        classify_observation(&modified, &automatic),
        ObservationClass::Terminal(_, _, _)
    ));
}
#[test]
fn stale_snapshots_of_incomplete_operations_cannot_reopen_quota_or_duplicate_claims() {
    use WorkerTransitionV1::*;
    let w = worker(4);
    let creating = advance(&w, Prepare);
    let issued = advance(&creating, CreateIssued);
    let ready = advance(
        &issued,
        Created {
            inspection: inspection(&issued),
        },
    );
    let assert_no = |state: WorkerV1, step: WorkerTransitionV1| {
        let m = mutation(&state, step);
        assert!(apply(state, &m).is_err());
    };
    for (stage, action) in [
        (w.clone(), Stop),
        (w.clone(), CreateIssued),
        (w.clone(), StartClaim { emitter_id: id(99) }),
        (
            creating.clone(),
            Created {
                inspection: inspection(&w),
            },
        ),
        (creating.clone(), CancelReserved),
        (
            w.clone(),
            CleanupResult {
                removed: true,
                error: None,
            },
        ),
    ] {
        assert_no(stage, action);
    }
    let mut no_quota = w.clone();
    no_quota.quota_held = false;
    assert_no(no_quota, Prepare);
    let mut no_quota = ready.clone();
    no_quota.quota_held = false;
    assert_no(no_quota, StartClaim { emitter_id: id(90) });
    let mut no_quota = issued.clone();
    no_quota.quota_held = false;
    assert_no(
        no_quota,
        Created {
            inspection: inspection(&w),
        },
    );
    let mut bad_receipt = ready.clone();
    bad_receipt.attempt.container_id = None;
    assert_no(bad_receipt, StartClaim { emitter_id: id(90) });
    let mut repeated = ready.clone();
    repeated.attempt.start_operation_id = Some(id(70));
    assert_no(repeated, StartClaim { emitter_id: id(90) });
    let mut repeated = issued.clone();
    repeated.attempt.container_id = Some("present".into());
    assert_no(
        repeated,
        Created {
            inspection: inspection(&w),
        },
    );
    for item in ["", "\n", "a".repeat(1025).as_str()] {
        assert_no(
            w.clone(),
            Unknown {
                reason: item.into(),
            },
        );
    }
    let mut removed = worker(50);
    removed.quota_held = false;
    assert!(settle_unclaimed(&mut removed, Evidence::Absent).is_err());
    let mut in_doubt = worker(53);
    in_doubt.state = WorkerStateV1::InDoubt;
    assert!(settle_indoubt_operator(&mut in_doubt, Evidence::Absent).is_err());
}
#[test]
fn quota_limits_and_materialized_event_versions_have_closed_ranges() {
    let q = QuotaPolicyV1::default();
    q.validate().unwrap();
    for invalid in [
        QuotaPolicyV1 {
            version: 0,
            ..q.clone()
        },
        QuotaPolicyV1 {
            max_active_workers: 101,
            ..q.clone()
        },
        QuotaPolicyV1 {
            max_cpu_millis: 200001,
            ..q.clone()
        },
        QuotaPolicyV1 {
            max_memory_bytes: 107374182401,
            ..q.clone()
        },
        QuotaPolicyV1 {
            max_timeout_seconds: 0,
            ..q.clone()
        },
        QuotaPolicyV1 {
            max_timeout_seconds: 86401,
            ..q.clone()
        },
    ] {
        assert!(invalid.validate().is_err());
    }
    for kind in ["usage.reported", "worker_1-r2", "a".repeat(80).as_str()] {
        let event = Event::new(kind);
        event.validate().unwrap();
    }
    for kind in ["", "é", "a".repeat(81).as_str()] {
        assert!(Event::new(kind).validate().is_err());
    }
    let mut event = Event::new("activity.sample");
    event.session_id = Some("s".repeat(256));
    event.validate().unwrap();
    event.session_id = Some("s".repeat(257));
    assert!(event.validate().is_err());
}
'''

if __name__ == '__main__':
    sys.exit(main())
