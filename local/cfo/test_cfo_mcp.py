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


STORED_READS = ('overview', 'coverage', 'cash', 'spending', 'wealth', 'tax', 'risks', 'sources', 'health', 'transactions', 'obligations', 'reconciliation', 'producer_health')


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
        value = {"schema_version": 1, **value}
        Path(cfo.DATA).write_text("import json\nSTATE = None\nSECTIONS = " + repr(STORED_READS) + "\ndef query(root, section):\n value = json.loads(" + repr(json.dumps(value)) + ")\n if section == 'overview': return value\n return {'schema_version':value['schema_version'],'as_of':value.get('as_of'),section:value.get('household',{}).get(section,value.get(section))}\n")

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

    def test_every_installed_section_uses_its_actual_stored_read(self):
        value = {"as_of": cfo.now(), "coverage": {"status": "partial"},
                 "sources": [{"source": "synthetic-v6", "observed_at": "2026-12-01T00:00:00Z"}],
                 "risks": ["synthetic-only"], "health": {"runs": {"fixture": {"status": "failed"}}},
                 "household": {name: {"marker": name, "observed_at": "2026-11-30T00:00:00Z"}
                               for name in cfo.NATIVE_SECTIONS if name not in ("overview", "coverage", "sources", "risks", "health")}}
        value["household"]["transactions"] = {"fixture": {"records": [{"id": "synthetic-posting"}], "complete": False, "reconciled": False}}
        self.data(value)
        self.assertEqual(cfo.NATIVE_SECTIONS, STORED_READS)
        for section in STORED_READS:
            with self.subTest(section=section):
                result = cfo.call("query", {"section": section})
                self.assertEqual(result["status"], "partial")
                self.assertEqual(result["native_section"], section)
                if section != "overview":
                    self.assertEqual(result["read"][section], value["household"].get(section, value.get(section)))
                selected = result["evidence"] if result["read_is_evidence"] else result["read"]
                self.assertEqual(selected["as_of"], result["evidence"]["as_of"])
                self.assertEqual(result["evidence"]["sources"], value["sources"])
        self.assertFalse(cfo.query("transactions")["read"]["transactions"]["fixture"]["reconciled"])
        self.assertIn("not independent bank reconciliation", " ".join(cfo.query("reconciliation")["uncertainty"]))

    def test_native_schema_mismatch_blocks_but_missing_data_keeps_dated_coverage(self):
        self.data({"schema_version": 2, "as_of": cfo.now(), "coverage": {}, "sources": []})
        self.assertEqual(cfo.query("reconciliation")["status"], "blocked")
        stamp = cfo.now()
        self.data({"as_of": stamp, "coverage": {}, "sources": [], "household": {"reconciliation": None}})
        result = cfo.query("reconciliation")
        self.assertEqual(result["status"], "partial")
        self.assertIsNone(result["read"])
        self.assertEqual(result["evidence"]["as_of"], stamp)

    def test_overview_is_not_duplicated_and_selected_reads_have_independent_limits(self):
        self.data({"as_of": cfo.now(), "coverage": {"status": "complete"}, "sources": [],
                   "household": {"cash": {"padding": "x" * 1200000}}})
        result = cfo.query("overview")
        self.assertEqual(result["status"], "observed")
        self.assertTrue(result["read_is_evidence"])
        self.assertIsNone(result["read"])
        self.assertEqual(cfo.query("cash")["status"], "observed")

    def test_selected_quality_and_unknown_coverage_cannot_look_fresh_complete(self):
        self.data({"as_of": cfo.now(), "coverage": {"status": "complete"}, "sources": [],
                   "household": {"reconciliation": [{"stale": True, "status": "unknown"}]}})
        self.assertEqual(cfo.query("reconciliation")["status"], "stale")
        self.data({"as_of": cfo.now(), "coverage": {}, "sources": []})
        self.assertEqual(cfo.query("overview")["status"], "partial")

    def test_selected_only_quality_survives_a_clean_overview(self):
        for flag, expected in [({'stale': True}, 'stale'), ({'status': 'stale'}, 'stale'),
                               ({'source_status': 'stale'}, 'stale'), ({'status': 'unknown'}, 'partial'),
                               ({'complete': False}, 'partial')]:
            stamp = repr(cfo.now())
            Path(cfo.DATA).write_text("SECTIONS=('overview','transactions')\nSTATE=None\ndef query(root,section):\n if section=='overview': return {'schema_version':1,'as_of':" + stamp + ",'coverage':{'status':'complete'},'sources':[]}\n return {'schema_version':1,'as_of':" + stamp + ",'transactions':" + repr(flag) + "}\n")
            self.assertEqual(cfo.query('transactions')['status'], expected)

    def test_same_epoch_manifest_mutation_is_rejected(self):
        state = self.root / "mutable-state"
        state.mkdir()
        (state / "manifest.json").write_text("0")
        Path(cfo.DATA).write_text("from pathlib import Path\nSECTIONS=('overview','cash')\nSTATE=Path(" + repr(str(state)) + ")\ndef query(root,section):\n p=root/'manifest.json'\n p.write_text(str(int(p.read_text())+1))\n return {'schema_version':1,'as_of':'2026-12-28T00:00:00Z','coverage':{},'sources':[],'cash':{}}\n")
        self.assertEqual(cfo.query("cash")["status"], "blocked")

    def test_one_manifest_change_retries_then_accepts_stable_reads(self):
        state = self.root / 'mutable-once'
        state.mkdir()
        (state / 'manifest.json').write_text('0')
        stamp = repr(cfo.now())
        Path(cfo.DATA).write_text("from pathlib import Path\nSECTIONS=('overview','cash')\nSTATE=Path(" + repr(str(state)) + ")\ncalls=0\ndef query(root,section):\n global calls\n calls+=1\n if calls==1: (root/'manifest.json').write_text('1')\n return {'schema_version':1,'as_of':" + stamp + ",'coverage':{'status':'complete'},'sources':[],'cash':{'calls':calls}}\n")
        result = cfo.query('cash')
        self.assertEqual(result['status'], 'observed')
        self.assertEqual(result['evidence']['cash']['calls'], 3)
        self.assertEqual(result['read']['cash']['calls'], 4)

    def test_plan_and_scenario_are_not_computed_by_the_adapter(self):
        for section in ("plan", "scenario"):
            result = cfo.query(section)
            self.assertEqual(result["native_section"], "overview")
            self.assertIn("No complete plan or scenario", result["uncertainty"][-1])

    def test_torn_read_epochs_are_rejected(self):
        Path(cfo.DATA).write_text("SECTIONS=('overview','cash')\nSTATE=None\ndef query(root,section):\n return {'schema_version':1,'as_of':'2026-12-28T00:00:00Z' if section=='overview' else '2026-12-28T00:01:00Z','coverage':{},'sources':[],'cash':{}}\n")
        self.assertEqual(cfo.query("cash")["status"], "blocked")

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
            Path(cfo.DATA).write_text("import fcntl\nSTATE=None\nSECTIONS=('overview',)\ndef query(root,section):\n return {\"schema_version\":1,\"as_of\": " + repr(cfo.now()) + ", \"coverage\": {}, \"sources\": []}\nif __name__ == '__main__':\n with open(" + repr(str(lock_path)) + ", 'a') as lock:\n  fcntl.flock(lock, fcntl.LOCK_EX)\n")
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
