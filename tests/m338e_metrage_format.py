"""Offline branch tests against the checked-out AI-Guard Rust code: format.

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
DEPS_NEEDED = ['agentsandbox', 'serde', 'serde_json']
SPANS = {'src/diagnostics.rs': [(62, 66), (290, 352), (515, 517), (1583, 1599)],
 'src/diagnostics/render.rs': [(23, 24), (59, 185), (272, 362), (647, 804)],
 'src/diagnostics/output.rs': [(88, 99)]}
ADAPTERS = {}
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
    with tempfile.TemporaryDirectory(prefix="m338e-metrage-format-") as dirname:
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
use agentsandbox::diagnostics::{
    catalogue::{FindingCode, TARGET_PLACEHOLDER},
    report::{self, *},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
include!("src/diagnostics/output.rs");
include!("src/diagnostics.rs");
include!("src/diagnostics/render.rs");
// Only the output projection is required. No installation or inspection is run.
struct ReportV1 {
    findings: Vec<Finding>,
    limits: Vec<Finding>,
    summary: Summary,
}
fn empty() -> ReportV1 {
    ReportV1 {
        findings: vec![],
        limits: vec![],
        summary: Summary {
            status: SummaryStatus::Ok,
            exit_code: 0,
            counts: Counts::default(),
            truncated: false,
            omitted: Omitted::default(),
        },
    }
}
fn line(code: FindingCode) -> Finding {
    finding(code, Scope::Build, None, None)
}
fn item(text: &str) -> DataEntry {
    DataEntry {
        owner: Owner {
            kind: OwnerKind::Installation,
            id: None,
            masked: false,
        },
        role: DataRole::TenantStore,
        location: Location::InsideRoot,
        display: text.into(),
        presence: Presence::Present,
        sidecars: Vec::new(),
        content: ContentState::NotRead,
    }
}
#[test]
fn summary_counts_cases_and_report_limits_once_and_respects_priority() {
    let mut report = empty();
    finalise(&mut report);
    assert_eq!(
        (report.summary.exit_code, report.summary.counts),
        (0, Counts::default())
    );
    let mut entry = line(FindingCode::DataStoreAbsent);
    for s in [
        Status::Ok,
        Status::Info,
        Status::Warning,
        Status::NotAvailable,
        Status::NotChecked,
        Status::Unknown,
        Status::Error,
    ] {
        entry.status = s;
        if matches!(s, Status::NotAvailable | Status::NotChecked) {
            report.limits.push(entry.clone());
        } else {
            report.findings.push(entry.clone());
        }
        finalise(&mut report);
        assert_eq!(
            report.summary.exit_code,
            match s {
                Status::Error => 3,
                Status::Unknown => 4,
                _ => 0,
            }
        );
    }
    let fields = serde_json::to_value(report.summary.counts).unwrap();
    assert_eq!(fields.as_object().unwrap().len(), 7);
    assert!(fields.as_object().unwrap().values().all(|n| n == 1));
    let once = serde_json::to_value(&report.summary).unwrap();
    finalise(&mut report);
    assert_eq!(serde_json::to_value(&report.summary).unwrap(), once);
}
#[test]
fn report_order_is_stable_across_input_orders_and_reconstruction() {
    let mut a = empty();
    for code in [
        FindingCode::ProviderApiBillingNotice,
        FindingCode::OutputDetailOmitted,
        FindingCode::DataStoreAbsent,
        FindingCode::ProviderSelectionAmbiguous,
    ] {
        a.findings.push(line(code));
    }
    let mut b = empty();
    b.findings = a.findings.iter().rev().cloned().collect();
    finalise(&mut a);
    finalise(&mut b);
    assert_eq!(a.findings, b.findings);
    assert_eq!(a.summary, b.summary);
    let wire = serde_json::to_vec(&a.findings).unwrap();
    assert_eq!(
        serde_json::from_slice::<Vec<Finding>>(&wire).unwrap(),
        a.findings
    );
    assert!(
        a.findings
            .windows(2)
            .all(|p| (p[0].axis, p[0].code.as_str()) <= (p[1].axis, p[1].code.as_str()))
    );
}
#[test]
fn split_only_between_words_and_keep_quoted_display_names() {
    assert!(wrap("", 1).is_empty());
    assert_eq!(wrap("   bon    jour  ", 8), ["bon jour"]);
    assert_eq!(wrap("bon jour", 7), ["bon", "jour"]);
    let q = quoted("Projet \"Été\" atelier");
    assert_eq!(q, "\"Projet \\\"Été\\\" atelier\"");
    let text = format!("Rapport {q} fin");
    assert_eq!(
        wrap(&text, 10),
        vec![String::from("Rapport"), q.clone(), "fin".into()]
    );
    assert_eq!(entry_title("dossier", "R&D"), ["  dossier  \"R&D\""]);
    let long = entry_title("dossier", &"É".repeat(90));
    assert_eq!(long.len(), 2);
    assert!(long[1].starts_with("          \""));
    let mut out = Text::default();
    out.header("Titre  ", &"mot ".repeat(40));
    out.blank();
    out.labelled("Précision  ", &"étape ".repeat(42));
    let s = out.finish();
    assert!(s.starts_with("Titre  mot "));
    assert!(s.contains("\n\n          Précision  étape"));
    assert!(s.lines().all(|l| l.chars().count() <= 100));
    assert!(s.ends_with('\n'));
}
#[test]
fn source_lines_and_details_preserve_numbers_and_optional_fields() {
    let mut entry = finding(
        FindingCode::OutputDetailOmitted,
        Scope::Input {
            input: InputName::Model,
        },
        None,
        Some("demo"),
    );
    entry.message = "Document incomplet".into();
    entry.action = "Rouvrir le rapport".into();
    entry.origin.sources = vec![
        Source {
            file: "saisie".into(),
            field: Some("modèle".into()),
        },
        Source {
            file: "catalogue".into(),
            field: None,
        },
    ];
    entry.origin.consumer = Some("rapports".into());
    entry.origin.assumes = vec![InputName::Model];
    entry.requires = Some("nom du modèle".into());
    entry.details = Some(Details::JsonError {
        category: JsonErrorCategory::Eof,
        line: 90,
        column: 14,
    });
    entry.subjects = Some(Subjects {
        kind: SubjectKind::ProviderProfiles,
        total: 3,
        ids: vec![IdDisplay {
            id: "gpt-6-luna".into(),
            masked: false,
        }],
        omitted: 2,
    });
    let mut output = Text::default();
    finding_block(&mut output, &entry);
    let rendered = output.finish();
    for target in [
        "Document incomplet",
        "line 90, column 14",
        "category eof",
        "3 in total",
        "2 not listed",
        "gpt-6-luna",
        "saisie (modèle) and catalogue",
        "Rouvrir le rapport",
        "nom du modèle",
        "rapports",
    ] {
        assert!(rendered.contains(target), "{target}");
    }
    let simple = line(FindingCode::DataStoreAbsent);
    assert_eq!(basis_text(&simple), simple.basis.as_str());
    let mut text = Text::default();
    finding_block(&mut text, &simple);
    let display = text.finish();
    assert!(display.contains(simple.code.as_str()));
    assert!(!display.contains(" in total"));
}
#[test]
fn closing_sections_include_every_limit_without_merging_unavailable_with_unknown() {
    let mut report = empty();
    let mut blank = Text::default();
    closing_block(&mut blank, &report, Status::NotChecked, "WAIT");
    assert!(blank.finish().is_empty());
    for (code, status, as_limit) in [
        (
            FindingCode::DataOfflineInspectionNotAvailable,
            Status::NotAvailable,
            true,
        ),
        (
            FindingCode::TopologyRunningServicesNotChecked,
            Status::NotChecked,
            true,
        ),
        (
            FindingCode::ProviderManualLaunchPathNotChecked,
            Status::NotChecked,
            false,
        ),
        (
            FindingCode::ProviderSelectionNotResolved,
            Status::Unknown,
            false,
        ),
    ] {
        let mut entry = line(code);
        entry.status = status;
        assert_eq!(in_axis_section(status), status == Status::Unknown);
        if as_limit {
            report.limits.push(entry)
        } else {
            report.findings.push(entry)
        }
    }
    let mut out = Text::default();
    closing_block(&mut out, &report, Status::NotChecked, "WAIT");
    closing_block(&mut out, &report, Status::NotAvailable, "UNAVAILABLE");
    let text = out.finish();
    assert_eq!(text.matches("[not_checked]").count(), 2);
    assert_eq!(text.matches("[not_available]").count(), 1);
    assert!(!text.contains("[unknown]"));
    assert!(text.find("WAIT").unwrap() < text.find("UNAVAILABLE").unwrap());
}
#[test]
fn explicit_and_default_inputs_are_visibly_different() {
    for (name, display) in [
        (InputName::Runtime, "podman"),
        (InputName::Client, "codex"),
        (InputName::Model, "gpt-6-luna"),
        (InputName::MaxEvents, "100"),
        (InputName::ConfigDir, "exemple test"),
        (InputName::ProvidersFile, "demo"),
    ] {
        let explicit = Input {
            name,
            origin: InputOrigin::Cli,
            display: display.into(),
        };
        let assumed = Input {
            origin: InputOrigin::Default,
            ..explicit.clone()
        };
        assert!(input_line(&explicit).contains(name.flag()));
        assert!(input_line(&assumed).contains("default"));
        assert_ne!(input_line(&explicit), input_line(&assumed));
    }
    assert_eq!(axis_title(Axis::Output), "OUTPUT");
    assert_eq!(plural(1, "record"), "1 record");
    assert_eq!(plural(3, "record"), "3 records");
    assert_eq!(word(&42), "");
    assert_eq!(optional_text(&None), "not declared");
    assert_eq!(optional_text(&Some("é".into())), "\"é\"");
}
#[test]
fn per_list_count_cutoff_preserves_the_original_first_512_records() {
    for n in [0, 1, 511, 512, 513, 800] {
        let mut items = (0..n)
            .map(|i| item(&format!("dossier-{i}")))
            .collect::<Vec<_>>();
        if n >= 2 {
            items[1].sidecars = vec![Sidecar::Wal, Sidecar::Shm];
            assert!(data_fact(&items[1]).join(" ").contains("sidecars wal, shm"));
            assert!(data_fact(&items[0]).join(" ").contains("no sidecar"));
        }
        let (limited, omitted) = bounded(items.clone());
        assert_eq!(limited.len(), n.min(512));
        assert_eq!(limited, items[..limited.len()]);
        assert_eq!(omitted as usize, n - limited.len());
    }
}
fn array_at(size: usize) -> Vec<DataEntry> {
    let mut rows = vec![item(""); 512];
    let overhead = serde_json::to_vec(&rows).unwrap().len();
    let extra = size.checked_sub(overhead).unwrap();
    let n = rows.len();
    for (i, r) in rows.iter_mut().enumerate() {
        r.display = "a".repeat(extra / n + usize::from(i < extra % n));
    }
    assert_eq!(serde_json::to_vec(&rows).unwrap().len(), size);
    rows
}
#[test]
fn e010_serialized_list_budget_must_include_both_array_brackets() {
    for n in [
        report::MAX_ENTRY_LIST_BYTES,
        report::MAX_ENTRY_LIST_BYTES + 1,
    ] {
        let (kept, omitted) = bounded(array_at(n));
        let wire = serde_json::to_vec(&kept).unwrap();
        if n == report::MAX_ENTRY_LIST_BYTES {
            assert_eq!(wire.len(), n);
            assert_eq!(omitted, 0);
        }
        assert!(
            wire.len() <= report::MAX_ENTRY_LIST_BYTES,
            "{} serialized bytes kept for a {} byte array limit, omitted={}",
            wire.len(),
            report::MAX_ENTRY_LIST_BYTES,
            omitted
        );
    }
}
#[test]
fn array_budget_actually_reduces_the_page_after_an_additional_two_bytes() {
    let (kept, omitted) = bounded(array_at(report::MAX_ENTRY_LIST_BYTES + 2));
    assert_eq!(omitted, 1);
    assert_eq!(kept.len(), 511);
    assert!(serde_json::to_vec(&kept).unwrap().len() <= report::MAX_ENTRY_LIST_BYTES);
}
#[test]
fn count_only_and_detailed_sections_do_not_drop_totals_or_add_empty_lines() {
    let input = |left: usize, right: usize, omitted: u64| Details::TenantSetDifference {
        only_in_registry: vec![
            IdDisplay {
                id: "first".into(),
                masked: false
            };
            left
        ],
        only_in_plan: vec![
            IdDisplay {
                id: "last".into(),
                masked: false
            };
            right
        ],
        omitted,
    };
    assert_eq!(details_lines(&input(0, 0, 0)), vec![]);
    let mixed = details_lines(&input(1, 1, 1));
    assert_eq!(mixed.len(), 3);
    assert_eq!(mixed[2].1, "1 tenant");
    assert_eq!(
        details_lines(&Details::EngineProgram {
            explicit_program: true
        })[0]
            .1,
        "given explicitly"
    );
    assert!(
        details_lines(&Details::EngineProgram {
            explicit_program: false
        })[0]
            .1
            .contains("fixed")
    );
    let mut card = line(FindingCode::DataStoreAbsent);
    card.subjects = Some(Subjects {
        kind: SubjectKind::ProviderProfiles,
        total: 0,
        ids: vec![],
        omitted: 0,
    });
    let mut out = Text::default();
    finding_block(&mut out, &card);
    let text = out.finish();
    assert!(text.contains("0 in total"));
    assert!(!text.contains(" not listed"));
}
'''

if __name__ == '__main__':
    sys.exit(main())
