"""M338-C. Functional SQL contracts using the product statements and SQLite in RAM."""
import json
import os
from pathlib import Path
import re
import sqlite3
import unittest

ROOT = Path(os.environ.get("M338_SOURCE_ROOT", "."))


def source(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


def statement(body, start):
    # The reviewed Rust SQL literals have no escaped double quotes.
    pos = body.index('"' + start) + 1
    text = body[pos:body.index('"', pos)]
    if ";" in text:
        raise ValueError("Check statement boundary")
    return text.replace("\\\n", " ")


# The local recent/pending views apply their own post-filtering only after this SELECT.
BODY = source("src/audit/human/m321_suite.rs")
HEAD = 'SELECT id, payload, received_at FROM events WHERE kind ='
RECENT = statement(BODY[:BODY.index("fn m321_list_personal_pending_requests")], HEAD)
PENDING = statement(BODY[BODY.index("fn m321_list_personal_pending_requests"):], HEAD)
KIND = re.search(r'M321_PERSONAL_EGRESS_REQUEST_KIND: &str = "([^"]+)"', BODY)[1]


class Queue(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE events(seq INTEGER PRIMARY KEY, id TEXT, payload TEXT, received_at TEXT, kind TEXT)")

    def add(self, n, owner="other", kind=KIND):
        key = f"codex-m338-{n}"
        data = {"request_id": key, "owner_principal_id": owner}
        self.db.execute("INSERT INTO events VALUES(?,?,?,?,?)",
                        (n, key, json.dumps({"data":data}), "2027-01-01", kind))

    def projection(self, query, owner=None, resolved=()):
        # Reproduce only the two post-selection criteria. The real invocation is SQL.
        values = [json.loads(v)["data"] for _, v, _ in self.db.execute(query, (KIND,))]
        return [v["request_id"] for v in values
                if (owner is None or v["owner_principal_id"] == owner)
                and v["request_id"] not in resolved]

    def test_exact_limit_keeps_the_oldest_request(self):
        self.add(1, "caller")
        for seq in range(2, 201):
            self.add(seq)
        for query in (RECENT, PENDING):
            self.assertEqual(self.projection(query, "caller"), ["codex-m338-1"])

    def test_other_kinds_do_not_reduce_the_request_window(self):
        self.add(1, "caller")
        for seq in range(2, 402):
            self.add(seq, kind="unrelated")
        for query in (RECENT, PENDING):
            self.assertEqual(self.projection(query), ["codex-m338-1"])

    def test_recent_view_must_keep_the_only_item_for_the_caller(self):
        self.add(1, "caller")
        for seq in range(2, 202):
            self.add(seq)
        self.assertEqual(self.projection(RECENT, "caller"), ["codex-m338-1"])

    def test_pending_view_must_keep_the_only_open_item(self):
        for seq in range(1, 202):
            self.add(seq, "caller")
        resolved = {f"codex-m338-{n}" for n in range(2, 202)}
        self.assertEqual(self.projection(PENDING, "caller", resolved), ["codex-m338-1"])

    def test_newest_match_is_first(self):
        self.add(2, "caller")
        self.add(4, "caller")
        self.add(3, "caller")
        self.assertEqual(self.projection(PENDING), ["codex-m338-4", "codex-m338-3", "codex-m338-2"])


if __name__ == "__main__":
    unittest.main()
