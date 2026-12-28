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
        self.data({"as_of": cfo.now(), "coverage": {"status": "complete", "entities": {"Personal": "observed", "Bryanlabs": "observed"}},
                   "sources": ["synthetic-evidence"], "household": {"book_cash": "123.45", "available_cash": None}})

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.temp.cleanup()

    def data(self, value):
        Path(cfo.DATA).write_text("import json\nSTATE = None\ndef query(root, section):\n return json.loads(" + repr(json.dumps(value)) + ")\n")

    def start(self, key="same"):
        return cfo.call("research_start", {"request_key": key, "question": "Compare taxes and investments year over year", "context": "Prior conversation, synthetic only"})

    def test_latest_lookup_has_no_side_effect_or_synthetic_request(self):
        with self.assertRaises(ValueError):
            cfo.call("research_get", {"request_id": "latest"})
        with cfo.db() as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM jobs").fetchone()[0], 0)

    def test_latest_lookup_is_small_metadata_only_then_exact_id_reads_details(self):
        first = self.start("older")
        latest = self.start("newer")
        with cfo.db() as connection:
            connection.execute("UPDATE jobs SET created=? WHERE id=?", ("2026-01-01T00:00:00+00:00", first["id"]))
            connection.execute("UPDATE jobs SET created=?,result=? WHERE id=?", ("2026-01-02T00:00:00+00:00", json.dumps({"invented_evidence": "x" * 40000}), latest["id"]))
        receipt = cfo.call("research_get", {"request_id": "latest"})
        self.assertEqual(receipt["id"], latest["id"])
        self.assertEqual(set(receipt), {"id", "status", "created", "kind", "guidance"})
        self.assertLess(len(json.dumps(receipt)), 16000)
        self.assertNotIn("question", receipt)
        self.assertNotIn("context", receipt)
        self.assertNotIn("result", receipt)
        saved = cfo.call("research_get", {"request_id": receipt["id"]})
        self.assertEqual(saved["question"], latest["question"])
        self.assertEqual(len(saved["result"]["invented_evidence"]), 40000)

    def test_latest_is_never_a_control_target_or_arbitrary_selector(self):
        job = self.start()
        for name in ("research_cancel", "research_retry"):
            with self.assertRaises(ValueError):
                cfo.call(name, {"request_id": "latest"})
        for identifier in ("latest; SELECT", "latest-other", "*", "LATEST"):
            with self.assertRaises(ValueError):
                cfo.call("research_get", {"request_id": identifier})
        self.assertEqual(cfo.call("research_get", {"request_id": job["id"]})["status"], "queued")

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
        self.assertEqual(set(r["evidence"]["coverage"]["entities"]), {"Personal", "Bryanlabs"})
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

    def test_new_operation_preserves_cancelled_and_completed_requests(self):
        for terminal in ("cancelled", "complete"):
            original = self.start("original-" + terminal)
            if terminal == "cancelled":
                cfo.call("research_cancel", {"request_id": original["id"]})
            else:
                cfo.work_once()
            self.assertEqual(cfo.call("research_get", {"request_id": original["id"]})["status"], terminal)
            fresh = cfo.call("research_start", {"request_key": "fresh-" + terminal,
                "question": original["question"], "context": "A later explicit user start", "existing": "receipt"})
            self.assertNotEqual(fresh["id"], original["id"])
            self.assertEqual(fresh["status"], "queued")
            saved = cfo.call("research_get", {"request_id": original["id"]})
            self.assertEqual(saved["status"], terminal)
            self.assertEqual(saved["context"], original["context"])

    def test_receipt_retry_preserves_first_context(self):
        original = self.start()
        receipt = cfo.call("research_start", {"request_key": "same", "question": "COMPARE TAXES AND INVESTMENTS YEAR OVER YEAR", "context": "A later turn with different context", "existing": "receipt"})
        self.assertEqual(receipt["id"], original["id"])
        self.assertEqual(set(receipt), {"id", "status", "created", "kind", "guidance"})
        self.assertEqual(receipt["kind"], "cfo_research")
        self.assertIn("cfo__research_cancel", receipt["guidance"])
        saved = cfo.call("research_get", {"request_id": receipt["id"]})
        self.assertEqual(saved["question"], original["question"])
        self.assertEqual(saved["context"], original["context"])

    def test_receipt_retry_does_not_return_private_result(self):
        original = self.start()
        cfo.work_once()
        receipt = cfo.call("research_start", {"request_key": "same", "question": "Later wording", "context": "Later context", "existing": "receipt"})
        self.assertEqual(receipt["id"], original["id"])
        self.assertEqual(set(receipt), {"id", "status", "created", "kind", "guidance"})
        self.assertNotIn("result", receipt)
        with cfo.db() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM jobs").fetchone()[0], 1)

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

    def test_partial_research_is_blocked_and_retryable(self):
        first = self.start()
        with patch.object(cfo, "query", return_value={"status": "partial", "evidence": {"coverage": {"status": "partial"}}}):
            cfo.work_once()
        self.assertEqual(cfo.call("research_get", {"request_id": first["id"]})["status"], "blocked")
        self.assertEqual(cfo.call("research_retry", {"request_id": first["id"]})["status"], "queued")

    def test_notice_failure_does_not_block_later_jobs(self):
        first = self.start()
        cfo.work_once()
        second = self.start("second")
        with cfo.db() as c:
            c.execute("UPDATE jobs SET notified=0 WHERE id=?", (first["id"],))
        with patch.object(cfo, "notify", side_effect=OSError("synthetic disk unavailable")):
            cfo.work_once()
        self.assertEqual(cfo.call("research_get", {"request_id": second["id"]})["status"], "complete")

    def test_query_does_not_wait_on_refresh_writer_lock(self):
        lock_path = self.root / "writer.lock"
        with open(lock_path, "w") as lock:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
            Path(cfo.DATA).write_text("import fcntl\nSTATE=None\ndef query(root,section):\n return {\"as_of\": " + repr(cfo.now()) + ", \"coverage\": {}, \"sources\": []}\nif __name__ == '__main__':\n with open(" + repr(str(lock_path)) + ", 'a') as lock:\n  fcntl.flock(lock, fcntl.LOCK_EX)\n")
            self.assertNotEqual(cfo.query("overview")["status"], "blocked")

    def test_fresh_envelope_does_not_hide_stale_source(self):
        self.data({"as_of": cfo.now(), "coverage": {"status": "partial"}, "sources": [{"stale": True}]})
        self.assertEqual(cfo.query("overview")["status"], "stale")

    def test_oversized_request_returns_protocol_error(self):
        import subprocess
        request = {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "research_start", "arguments": {"request_key": "x", "question": "x", "context": "x" * 17000}}}
        result = subprocess.run([cfo.sys.executable, cfo.__file__], input=json.dumps(request) + "\n", text=True, capture_output=True, timeout=10,
                                env={**os.environ, "CFO_MCP_STATE": str(self.root / "rpc-state"), "CFO_OUTBOX": str(self.root / "rpc-outbox")})
        reply = json.loads(result.stdout)
        self.assertEqual(reply["id"], 7)
        self.assertEqual(reply["error"]["code"], -32602)

    def test_unknown_paths_and_mutations_refused(self):
        for tool, args in [("transfer", {}), ("research_get", {"request_id": "../../x"}),
                           ("research_start", {"request_key": "x", "question": "x"})]:
            with self.assertRaises(ValueError):
                cfo.call(tool, args)


if __name__ == "__main__":
    unittest.main()
