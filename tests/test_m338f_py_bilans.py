"""Cohérence de deux bilans de fin. Dictionnaires synthétiques, sans lancer de programme."""
from pathlib import Path
import sys

import pytest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests/e2e"))
try:
    import run_provider_case as suite
finally:
    sys.path.pop(0)


RUN = dict(cleanup={"state": "removed"}, exit_code=0, timed_out=False, output_captured=False,
           changed_files=0, session_id="run", volume="job-1")


def worker(*, removed=True, exhausted=False, code=0):
    return dict(attempt={"volume_name": "job-1"}, last_observation={"exit_code": code, "oom_killed": exhausted},
                cleanup_removed=removed)


def matched(observed, result):
    return suite.matched_tty_summary(dict(result=result), observed, "run")


def test_consistent_completion_has_the_same_observation_and_result():
    observed = worker()
    summary = matched(observed, RUN)
    assert summary == RUN
    suite.require_run_summary(summary, changes=0)
    assert suite.tty_terminal_result(observed, summary) == dict(
        exit_code=0, cleanup_removed=True, oom_killed=False, timed_out=False,
        control_deadline=None, transport_stop_reason=None)


@pytest.mark.parametrize("change", [
    {"exit_code": False}, {"exit_code": 0.0}, {"exit_code": 1}, {"volume": "job-2"},
    {"session_id": "previous"}, {"volume": None}, {"session_id": None},
])
def test_other_observations_do_not_match(change):
    assert matched(worker(), {**RUN, **change}) is None


@pytest.mark.parametrize("change", [
    {"changed_files": False}, {"changed_files": 0.0}, {"changed_files": 1}, {"timed_out": True},
    {"output_captured": 0}, {"cleanup": {"state": "unknown"}}, {"cleanup": None}, {"postprocessing_error": "partial"},
])
def test_bad_result_never_proves_completion(change):
    with pytest.raises(suite.CaseError):
        suite.require_run_summary({**RUN, **change}, changes=0)


@pytest.mark.parametrize("code", [-(1 << 63), -1, 0, 1, (1 << 63)-1])
def test_exit_status_roundtrips_exactly(code):
    result = dict(RUN, exit_code=code)
    assert matched(worker(code=code), result) == result
    assert suite.tty_terminal_result(worker(code=code), result)["exit_code"] == code


@pytest.mark.parametrize("code", [None, False, 0.0, -(1 << 63)-1, 1 << 63])
def test_invalid_exit_status_is_unknown(code):
    result = dict(RUN, exit_code=code)
    assert matched(worker(code=code), result) is None
    assert suite.tty_terminal_result(worker(code=code), result)["exit_code"] is None


@pytest.mark.parametrize("removed,exhausted", [(True, True), (False, False), (False, True)])
def test_contradictory_final_observations_cannot_be_passed_as_clean(removed, exhausted):
    observed = worker(removed=removed, exhausted=exhausted)
    facts = suite.tty_terminal_result(observed, RUN)
    assert facts["cleanup_removed"] is removed and facts["oom_killed"] is exhausted
    summary = matched(observed, RUN)
    if summary is None:
        return
    try:
        suite.require_run_summary(summary, changes=0)
    except suite.CaseError:
        return
    pytest.fail(f"clean exit accepted despite {facts!r}")


@pytest.mark.parametrize("deadline", ["observation_window", "original_execution_deadline"])
@pytest.mark.parametrize("stop", ["no_owned_worker", "already_stopped", "engine_acknowledged", "unconfirmed"])
def test_explicit_interruption_remains_reported_and_cannot_be_called_clean(deadline, stop):
    detail = dict(deadline=deadline, stop=stop)
    result = dict(RUN, control_deadline=detail)
    actual = suite.tty_terminal_result(worker(), result)
    assert actual["control_deadline"] == detail
    with pytest.raises(suite.CaseError):
        suite.require_run_summary(result, changes=0)
