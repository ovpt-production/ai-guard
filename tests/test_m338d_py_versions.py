"""Contrat des noms de versions et classement des changements, entrées exclusivement locales."""
from datetime import date
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest


ROOT = Path.cwd()
sys.path.insert(0, str(ROOT / ".github/scripts"))
try:
    import resolve_oci_tags as tags
    import render_release_notes as notes
finally:
    sys.path.pop(0)


DAY = date(2027, 1, 1)
STABLE = "v27.01.01.1"
RC = STABLE + "-rc.3"
OLD = "v26.12.31.9"


def resolve(**values):
    params = dict(event_name="push", ref_type="branch", ref_name="main", git_tags=[OLD, "v27.01.01.0"],
                  today_utc=DAY, include_legacy_fallback=False)
    return tags.resolve_oci_tags(**{**params, **values})


@pytest.mark.parametrize("label,expected", [
    ("v28.02.29.2", (28, 2, 29, 2, "")), ("v26.02.29.2", None), ("v26.04.31.1", None),
    ("v0.9.9", None), ("v26.01.01.1-rc..4", None), ("v26.01.01.1-rc.", None),
    ("v26.01.01.1-rc.lock", None), ("v26.01.01.1-rc.2", (26, 1, 1, 1, "rc.2")),
])
def test_parser_and_changelog_agree(label, expected):
    assert tags.parse_calver(label) == expected
    assert notes._valid_calver(label) == bool(expected)


def test_next_train_ignores_previews_and_sorts_integers():
    observed = [OLD, "v27.01.01.1", "v27.01.01.10", "v27.01.01.9", "v27.01.01.11-qa", "other"]
    assert tags.next_calver_for_date(iter(observed), DAY) == "v27.01.01.11"
    assert tags.previous_stable_calver(iter(observed)) == "v27.01.01.10"
    assert tags.previous_stable_calver(iter(observed), "v27.01.01.10-rc.1") == "v27.01.01.9"


def test_midnight_rollover_and_deduplication():
    result = tags.compute_release_source_candidates("v27.01.01.0", "a" * 40, [OLD],
                                                     commit_date_utc=date(2026, 12, 31))
    assert result[:3] == ["v27.01.01.0-qa", "v26.12.31.10-qa", OLD]
    assert len(result) == len(set(result)) and "sha-" + "a" * 40 in result
    assert tags.compute_release_source_candidates(RC, "", [OLD, "v27.01.01.0"], commit_date_utc=DAY) == [
        STABLE + "-qa", "v27.01.01.0", STABLE + "-dev"]
    with pytest.raises(ValueError):
        tags.compute_release_source_candidates("v0.1.1", "", [])


@pytest.mark.parametrize("branch,channel", [("main", "qa"), ("dev", "dev")])
def test_dev_and_qa_are_distinct_from_stable(branch, channel):
    selected = resolve(ref_name=branch)
    assert selected.channel == channel and selected.primary_tag == STABLE + "-" + channel
    assert selected.tags == [selected.primary_tag] and selected.should_push and not selected.update_latest
    dry = resolve(ref_name=branch, dry_run=True, explicit_tag=selected.primary_tag)
    assert dry.tags == selected.tags and not dry.should_push


@pytest.mark.parametrize("values", [{"ref_type": "tag"}, {"event_name": "release"},
                                     {"event_name": "pull_request"}, {"ref_name": "feature/receipts"}])
def test_non_release_events_produce_no_mutating_plan(values):
    result = resolve(**values)
    assert result.tags == [] and not result.should_push and not result.update_latest


@pytest.mark.parametrize("options", [
    {"workflow_role": "invalid"}, {"explicit_channel": "prod"}, {"explicit_tag": "latest"},
    {"explicit_tag": "bad"}, {"explicit_tag": STABLE + "-dev"}, {"workflow_role": "release"},
    {"workflow_role": "release", "explicit_tag": "latest"}, {"workflow_role": "release", "explicit_tag": "v1.0.0"},
])
def test_invalid_version_inputs_rejected(options):
    with pytest.raises(ValueError):
        resolve(**options)


@pytest.mark.parametrize("tag,expected", [(STABLE, "prod"), (RC, "prerelease"),
                                          (STABLE + "-qa", "prerelease"), (STABLE + "-dev", "prerelease")])
def test_preview_preserves_intended_channel(tag, expected):
    live_plan = resolve(workflow_role="release", ref_type="tag", ref_name=tag)
    dry_plan = resolve(workflow_role="release", ref_type="tag", ref_name=tag, dry_run=True)
    assert dry_plan.channel == live_plan.channel == expected
    assert dry_plan.tags == live_plan.tags and not dry_plan.update_latest and not dry_plan.should_push
    assert live_plan.update_latest == ("latest" in live_plan.tags) == (expected == "prod")


def test_rc_never_becomes_a_stable_alias_by_option():
    try:
        plan = resolve(workflow_role="release", explicit_tag=RC, prerelease_mode="false")
    except ValueError:
        return
    assert not plan.update_latest and "latest" not in plan.tags, (plan.channel, plan.tags)


def test_feature_branch_is_not_main_when_channel_override_is_supplied():
    try:
        plan = resolve(ref_name="feature/wizard", explicit_channel="qa")
    except ValueError:
        return
    assert not plan.should_push, (plan.channel, plan.tags)


def test_normalized_name_is_the_one_returned():
    try:
        selected = resolve(explicit_tag=" " + STABLE + "-qa ")
    except ValueError:
        return
    assert selected.primary_tag == STABLE + "-qa", repr(selected.primary_tag)


def test_local_history_order_and_previous_stable(monkeypatch, tmp_path):
    fake = Mock(return_value="\n".join(["v1.2.1", STABLE, STABLE + "-rc.10", STABLE + "-rc.2", OLD]))
    monkeypatch.setattr(notes, "_run_git", fake)
    assert notes._detect_previous_tag(STABLE, "0" * 40, tmp_path) == STABLE + "-rc.10"
    fake.return_value = "v1.9.9\nv1.10.1\n"
    assert notes._detect_previous_tag(STABLE, "0" * 40, tmp_path) == "v1.10.1"
    fake.return_value = ""
    assert notes._detect_previous_tag(STABLE, "0" * 40, tmp_path) == ""


def test_changelog_buckets_and_breaking_changes(monkeypatch, tmp_path):
    messages = [("feat(sync)!: Export avec reprise", ""), ("fix: 1. Corriger le tri", ""),
                ("docs: Guide", "~~~text\nBREAKING CHANGE: exemple\n~~~\n"),
                ("chore: Notes", "BREAKING CHANGE: ordre du tri"),
                ("misc: Matrice", ""), ("", "")]
    raw = "".join(f"{i:040d}\0{title}\0{body}\0" for i, (title, body) in enumerate(messages))
    fake = Mock(return_value=raw)
    monkeypatch.setattr(notes, "_run_git", fake)
    result = notes._collect_commits(OLD, "0" * 40, tmp_path)
    assert len(result["breaking"]) == 2 and len(result["perf_ux"]) == 2
    assert "**sync**" in result["feat"][0] and "1\\. Corriger" in result["fix"][0]
    assert "Commit sans objet" in result["other"][1]
    fake.return_value = "incomplet\0"
    with pytest.raises(SystemExit):
        notes._collect_commits("", "0" * 40, tmp_path)
    fake.return_value = ""
    assert not any(notes._collect_commits("", "0" * 40, tmp_path).values())


def test_initial_and_incremental_migration_paths(monkeypatch, tmp_path):
    fake = Mock(return_value="sql/migrations/a.sql\0sql/migrations/sub/b.sql\0README.md\0")
    monkeypatch.setattr(notes, "_run_git", fake)
    globs = ["./sql/migrations/**/*.sql"]
    assert notes._detect_migrations("", "0" * 40, globs, tmp_path) == [
        "`sql/migrations/a.sql`", "`sql/migrations/sub/b.sql`"]
    fake.return_value = "M\0sql/migrations/a.sql\0M\0notes.txt\0"
    assert notes._detect_migrations(OLD, "0" * 40, globs, tmp_path) == [
        "M " + chr(96) + "sql/migrations/a.sql" + chr(96)]
    assert notes._detect_migrations(OLD, "0" * 40, [], tmp_path) == []
