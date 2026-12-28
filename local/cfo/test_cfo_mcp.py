import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cfo", Path(__file__).with_name("cfo_mcp.py"))
cfo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cfo)


class CFOTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.patches = [patch.object(cfo, "ROOT", self.root / "jobs"),
                        patch.object(cfo, "OUTBOX", self.root / "outbox"),
                        patch.object(cfo, "DATA", str(self.root / "cfo-data"))]
        for p in self.patches:
            p.start()
        self.data({"as_of": cfo.now(), "coverage": {"Personal": "partial", "Bryanlabs": "partial"},
                   "sources": ["synthetic-evidence"], "household": {"book_cash": "123.45", "available_cash": None}})

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.temp.cleanup()

    def data(self, value):
        Path(cfo.DATA).write_text("import json\nprint(" + repr(json.dumps(value)) + ")\n")

    def start(self, key="same"):
        return cfo.call("research_start", {"request_key": key, "question": "Compare taxes and investments year over year", "context": "Prior conversation, synthetic only"})

    def test_read_only_query_surface(self):
        t = cfo.tools()[0]
        self.assertTrue(t["annotations"]["readOnlyHint"])
        self.assertEqual(set(t["inputSchema"]["properties"]["section"]["enum"]), set(cfo.SECTIONS))
        for bad in ("transfer", "refresh", "cancel", "approve", "overview; id"):
            with self.assertRaises(ValueError):
                cfo.call("query", {"section": bad})
        with self.assertRaises(ValueError):
            cfo.call("query", {"section": "overview", "entity": "other", "shell": "id"})

    def test_entities_and_book_basis_unchanged(self):
        r = cfo.call("query", {"section": "overview"})
        self.assertEqual(set(r["evidence"]["coverage"]), {"Personal", "Bryanlabs"})
        self.assertIsNone(r["evidence"]["household"]["available_cash"])
        self.assertIn("not bank-available", r["uncertainty"][0])

    def test_stale_not_current(self):
        self.data({"as_of": "2020-01-01T00:00:00Z", "coverage": {}, "sources": []})
        r = cfo.query("comparison")
        self.assertEqual(r["status"], "stale")
        self.assertTrue(r["stale"])
        self.assertIn("matching period comparisons", r["uncertainty"][-1])

    def test_timeout_sanitized(self):
        import subprocess
        with patch.object(cfo.subprocess, "run", side_effect=subprocess.TimeoutExpired("private", 20)):
            r = cfo.query("tax")
        self.assertEqual(r["status"], "blocked")
        self.assertIsNone(r["evidence"])
        self.assertNotIn("private", json.dumps(r))

    def test_malformed_source_blocked(self):
        self.data({"household": {"cash": 0}})
        self.assertEqual(cfo.query("wealth")["status"], "blocked")

    def test_persist_restart_and_single_generic_notice(self):
        first = self.start()
        self.assertEqual(first["status"], "queued")
        self.assertEqual(first["id"], self.start()["id"])
        cfo.work_once()
        result = cfo.call("research_get", {"request_id": first["id"]})
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["context"], first["context"])
        cfo.work_once()
        files = list((cfo.OUTBOX / "pending").glob("*.json"))
        self.assertEqual(len(files), 1)
        notice = json.loads(files[0].read_text())
        self.assertNotIn("123.45", json.dumps(notice))
        self.assertNotIn("taxes", json.dumps(notice))
        self.assertIn(first["id"], notice["summary"])
        self.assertEqual(os.stat(cfo.ROOT / "research.sqlite").st_mode & 0o777, 0o600)

    def test_idempotency_key_cannot_replace_context(self):
        self.start()
        with self.assertRaises(ValueError):
            cfo.call("research_start", {"request_key": "same", "question": "different", "context": "other"})

    def test_cancel_before_and_after_work(self):
        first = self.start()
        cfo.call("research_cancel", {"request_id": first["id"]})
        cfo.work_once()
        self.assertEqual(list(cfo.OUTBOX.glob("pending/*.json")), [])
        second = self.start("next")
        cfo.work_once()
        cfo.call("research_cancel", {"request_id": second["id"]})
        self.assertEqual(list(cfo.OUTBOX.glob("pending/*.json")), [])

    def test_crash_running_recovery(self):
        first = self.start()
        with cfo.db() as c:
            c.execute("UPDATE jobs SET status='running' WHERE id=?", (first["id"],))
        cfo.work_once()
        self.assertEqual(cfo.call("research_get", {"request_id": first["id"]})["status"], "complete")

    def test_spooled_before_crash_does_not_duplicate(self):
        self.start()
        cfo.work_once()
        with cfo.db() as c:
            c.execute("UPDATE jobs SET notified=0,alert_id=NULL")
        cfo.work_once()
        self.assertEqual(len(list(cfo.OUTBOX.glob("pending/*.json"))), 1)

    def test_retry_blocked_source_no_second_notice(self):
        first = self.start()
        with patch.object(cfo, "query", return_value={"status": "blocked", "evidence": None}):
            cfo.work_once()
        self.assertEqual(cfo.call("research_get", {"request_id": first["id"]})["status"], "blocked")
        cfo.call("research_retry", {"request_id": first["id"]})
        cfo.work_once()
        self.assertEqual(cfo.call("research_get", {"request_id": first["id"]})["status"], "complete")
        self.assertEqual(len(list(cfo.OUTBOX.glob("pending/*.json"))), 1)

    def test_unknown_paths_and_mutations_refused(self):
        for tool, args in [("transfer", {}), ("research_get", {"request_id": "../../x"}),
                           ("research_start", {"request_key": "x", "question": "x"})]:
            with self.assertRaises(ValueError):
                cfo.call(tool, args)


if __name__ == "__main__":
    unittest.main()
