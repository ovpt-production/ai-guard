"""Contrôles des reçus de parcours, sans console interactive, client externe ou navigateur."""
from pathlib import Path
import sys
from types import SimpleNamespace
import json

import pytest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests/e2e"))
try:
    import run_provider_case as suite
    import interactive_driver as tty
finally:
    sys.path.pop(0)


def uid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


RUN = dict(cleanup={"state": "removed"}, exit_code=0, timed_out=False, output_captured=False,
           changed_files=1, session_id=uid(1), volume="job-1")
WORKER = dict(attempt={"volume_name": "job-1"}, last_observation={"exit_code": 0, "oom_killed": False}, cleanup_removed=True)
TERMINAL = dict(session_id=uid(1), container_id="a" * 64, manifest_digest="b" * 64,
                result_audit_seq=3, cleanup_audit_seq=4, scan_audit_seq=5, exit_code=0,
                oom_killed=False, output_captured=False, changed_files=1)


def test_one_exact_result_matches_both_receipts():
    assert suite.require_run_summary(RUN, changes=1) is None
    tty_result = dict(RUN, changed_files=0)
    assert suite.matched_tty_summary(dict(result=tty_result), WORKER, uid(1)) == tty_result
    assert suite.require_run_summary(tty_result, changes=0) is None
    actual = suite.tty_terminal_result(WORKER, tty_result)
    assert actual["exit_code"] == 0 and actual["cleanup_removed"] is True and actual["timed_out"] is False
    assert suite.broker_terminal_facts(TERMINAL)["result_audit_seq"] == 3


@pytest.mark.parametrize("extra", [
    {"exit_code": 1}, {"timed_out": True}, {"cleanup": {}}, {"output_captured": True},
    {"changed_files": 2}, {"control_deadline": {"stop": "unconfirmed"}},
    {"postprocessing_error": "partial"}, {"transport_stop_reason": "late"},
])
def test_failure_and_interruption_do_not_prove_a_clean_run(extra):
    with pytest.raises(suite.CaseError):
        suite.require_run_summary({**RUN, **extra}, changes=1)


@pytest.mark.parametrize("extra", [{"exit_code": False}, {"changed_files": True}, {"exit_code": 0.0}, {"changed_files": 1.0}])
def test_summary_counts_are_integers_like_the_broker_oracle(extra):
    with pytest.raises(suite.CaseError):
        suite.broker_terminal_facts({**TERMINAL, **extra})
    with pytest.raises(suite.CaseError):
        suite.require_run_summary({**RUN, **extra}, changes=1)


@pytest.mark.parametrize("extra", [
    {"volume": "job-2"}, {"exit_code": False}, {"session_id": uid(2)}, {"exit_code": 5},
])
def test_durable_tty_summary_must_match_the_observation(extra):
    assert suite.matched_tty_summary({"result": {**RUN, **extra}}, WORKER, uid(1)) is None


def test_terminal_reason_and_deadline_have_an_explicit_fallback():
    deadline = {"deadline": "observation_window", "stop": "unconfirmed"}
    result = suite.tty_terminal_result(WORKER, dict(RUN, transport_stop_reason="different", control_deadline=deadline))
    assert result["control_deadline"] == deadline and result["transport_stop_reason"] == "unclassified"
    result = suite.tty_terminal_result(WORKER, dict(RUN, control_deadline={**deadline, "stop": "unknown"}))
    assert result["control_deadline"] is None


@pytest.mark.parametrize("state", ["pending", "cancelled", "review", "terminal", "ambiguous", "refused"])
def test_broker_operation_state_does_not_change_operation_identity(state):
    expected = {"state": state}
    packet = dict(version=1, operation_id=uid(1), cancel_requested=False, outcome=expected)
    result = SimpleNamespace(returncode=0, stdout=json.dumps({"job": packet}))
    assert suite.broker_job_result(suite.broker_reply(result, "job"), uid(1)) == expected
    for extra in (dict(operation_id=uid(2)), dict(version=True), dict(cancel_requested=1), dict(outcome={"state": "other"})):
        with pytest.raises(suite.CaseError):
            suite.broker_job_result({**packet, **extra}, uid(1))


@pytest.mark.parametrize("client,model", [("codex", "gpt-6-luna"), ("claude-code", "claude-haiku-5-5")])
def test_browser_receipt_has_distinct_event_ids_and_the_expected_model(client, model):
    args = SimpleNamespace(transport="batch", client=client, auth_mode="api", runtime="docker", worker_provenance=True)
    obj = dict(mode="session_trace", session=uid(1), transport="batch", client=client.replace("-", "_"),
               authMode="api", requestedModel=model, runtime="docker", workerId=uid(2), fileSha256="a" * 64,
               decisionEventId=uid(3), terminalEventId=uid(4), exportEventId=uid(5), fileEventId=uid(6),
               auditExportSha256="b" * 64, exportManifestSha256="c" * 64, count=4, browser="148.0.1",
               workerProvenance="displayed_fields_match_registry")
    def parse(**changes):
        return suite.browser_evidence({**obj, **changes}, uid(1), uid(2), "a" * 64, args)
    result = parse()
    assert result["chromium_version"] == "148.0.1" and result["audit_export_event_count"] == 4
    for extra in (dict(requestedModel="other"), dict(session=uid(8)), dict(count=True), dict(count=3),
                  dict(fileEventId=uid(5)), dict(fileEventId=None), dict(workerProvenance="missing")):
        with pytest.raises(suite.CaseError):
            parse(**extra)


def test_compaction_preserves_split_multibyte_text_and_ignores_style_bytes():
    compact = tty.Compactor()
    inputs = [b"\x1b[3", b"2mD\xc3", b"\xa9but \x1b[0m", b"\nFI", b"N"]
    assert b"".join(compact.feed(chunk) for chunk in inputs).decode() == "DébutFIN"


@pytest.mark.parametrize("field,value", [("receipts", 2.0), ("cli_exit_status", False), ("termios_restored", "no")])
def test_interactive_success_is_strictly_typed(field, value):
    fields = dict(stage="complete", receipts=2, cli_exit_status=0, termios_restored=True)
    assert tty.InteractiveProof(**fields).passed is True
    result = tty.InteractiveProof(**{**fields, field: value}).passed
    assert not result, result
