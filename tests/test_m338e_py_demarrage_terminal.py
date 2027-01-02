"""Flux d'affichage découpé, temporisation et sélection de réponse. Aucun terminal ouvert."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests/e2e"))
try:
    import interactive_driver as ui
finally:
    sys.path.pop(0)


START = ui.screen("start", "Démarrer le projet", "enter")
CHANGE = ui.screen("choose", "Choisir un fichier", "down", "enter")
READY = ui.screen("ready", "Projet ouvert")


def responder():
    return ui.Responder((START, CHANGE, READY), 0)


def test_utf8_start_screen_survives_every_split_and_style_sequence():
    message = "Démarrer \x1b[34mle \x1b[0mprojet".encode()
    for cut in range(1, len(message)):
        session = responder()
        session.observe(message[:cut], 1, allow_answers=True)
        session.observe(message[cut:], 1, allow_answers=True)
        assert not session.due(1 + ui.SETTLE - .01)
        assert session.due(1 + ui.SETTLE)
        selected = session.take(1 + ui.SETTLE)
        assert selected.name == "start" and selected.keys == ("enter",)
        assert session.timeline.count("+1.0s output:first") == 1
        assert session.total_bytes == len(message)


def test_redraw_does_not_move_deadline_and_a_new_action_replaces_the_pending_one():
    session = responder()
    session.observe(START.needle, 1, allow_answers=True)
    session.observe(START.needle, 2, allow_answers=True)
    assert session.due(1 + ui.SETTLE)
    session.observe(CHANGE.needle, 3, allow_answers=True)
    assert not session.due(3.1)
    assert session.take(3 + ui.SETTLE).name == "choose"
    assert session.answers == {"choose": 1}


def test_latest_pending_action_in_a_chunk_wins_even_with_extra_line_breaks():
    session = responder()
    session.observe(CHANGE.needle + b"\r\n" + START.needle, 1, allow_answers=True)
    assert session.take(3).name == "start"
    assert not session.due(8)
    session.observe(START.needle, 4, allow_answers=True)
    assert not session.due(8)
    session.observe(START.needle, 7, allow_answers=True)
    assert session.take(9).name == "start"


def test_repetition_is_bounded_and_tail_keeps_first_hit():
    session = responder()
    for n in range(ui.MAX_ANSWERS):
        t = 10 * n
        session.observe(START.needle, t, allow_answers=True)
        assert session.take(t + 2).name == "start"
    session.observe(START.needle, 100, allow_answers=True)
    assert not session.due(200)
    assert session.answers == {"start": ui.MAX_ANSWERS}
    session.observe(READY.needle, 102, allow_answers=False)
    session.observe(READY.needle, 103, allow_answers=False)
    assert len([e for e in session.timeline if "screen:ready" in e]) == 1


def test_new_noninteractive_screen_cancels_stale_keyboard_action():
    session = responder()
    session.observe(START.needle, 1, allow_answers=True)
    session.observe(b"\x1b[2J" + READY.needle, 1.2, allow_answers=True)
    assert "ready" in session.seen
    assert not session.due(5), "the previous screen still offers Enter after the project opened"


def test_clear_screen_cannot_concatenate_two_incomplete_screen_titles():
    session = responder()
    session.observe("Démarrer ".encode(), 1, allow_answers=True)
    session.observe(b"\x1b[2J", 1.2, allow_answers=True)
    session.observe(b"le projet", 1.3, allow_answers=True)
    assert session.pending is None, "two different screens became one startup prompt"


def test_disabling_answers_while_waiting_does_not_leave_a_key_due():
    session = responder()
    session.observe(CHANGE.needle, 1, allow_answers=True)
    session.observe(READY.needle, 1.1, allow_answers=False)
    assert not session.due(8), "stale key pending during read-only observation"


def test_empty_screen_list_and_activity_window():
    session = ui.Responder((), 0)
    session.observe(b"", .5, allow_answers=True)
    assert not session.output_seen
    session.observe(b"abc", 1, allow_answers=True)
    session.observe(b"def", ui.ACTIVITY_WINDOW, allow_answers=True)
    session.observe(b"g", ui.ACTIVITY_WINDOW + .1, allow_answers=True)
    session.activity(ui.ACTIVITY_WINDOW + .2, final=True)
    assert session.tail == b"" and session.total_bytes == 7
    assert [s.split()[-1] for s in session.timeline] == ["output:first", "output:6B", "output:1B"]
    for i in range(ui.TIMELINE_LIMIT + 10):
        session.note("step", float(i))
    assert len(session.timeline) == ui.TIMELINE_LIMIT


@pytest.mark.parametrize("divider", [b"", b"\x1b[0m", b"\x1b[31m", b"\x1b[38;5;64m", b"\x1b[48;2;0;64;167m"])
def test_visible_receipt_stays_matchable_across_style_changes(divider):
    reader = ui.Marker("~READ")
    assert not reader.feed(b"~RE")
    assert reader.feed(divider + b"AD")
    reader.expect("~NEXT")
    assert not reader.feed(b"~READ")
    assert reader.feed(b"~~NEXT")


@pytest.mark.parametrize("change", [b"\n", b"\r", b"\x1b[2J", b"\x1b[3C", b"\x1b]title\x07",
                                    b"\x1b]title\x1b\\", b"\x1b(B"])
def test_two_fragments_across_a_screen_change_are_not_one_receipt(change):
    reader = ui.Marker("~OPEN")
    assert not reader.feed(b"~OP")
    assert not reader.feed(change + b"EN")
    assert reader.feed(b"~OPEN")
