#!/usr/bin/env python3
"""Private CFO query bridge. No financial mutations or arbitrary command inputs."""
import concurrent.futures
from contextlib import contextmanager
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

HOME = Path(os.environ.get("CFO_HOME", "/Users/danb"))
ROOT = Path(os.environ.get("CFO_MCP_STATE", str(HOME / ".local/state/household-cfo/requests")))
DATA = os.environ.get("CFO_DATA", str(HOME / ".local/bin/cfo-data"))
OUTBOX = Path(os.environ.get("CFO_OUTBOX", str(HOME / ".tia-outbox")))
SECTIONS = {"overview": "overview", "cash_flow": "cash", "spending": "spending",
            "obligations": "risks", "wealth": "wealth", "plan": "overview", "tax": "tax",
            "comparison": "overview", "scenario": "overview"}
LIMIT = 2 * 1024 * 1024
TIMEOUT = 20
WRITE_LOCK = threading.Lock()


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def schema(properties, required=()):
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


def text(maximum=2000):
    return {"type": "string", "minLength": 1, "maxLength": maximum}


def tools():
    return [
        {"name": "query", "description": "Read household finances now: overview, cash flow, spending, obligations, wealth, plan, tax, comparison or scenario. Returns dated evidence, coverage and uncertainty. Book cash is NOT available bank cash. No financial actions. Unsupported calculations are unknown, not estimates.",
         "inputSchema": schema({"section": {"type": "string", "enum": list(SECTIONS)}}, ["section"]),
         "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}},
        {"name": "research_start", "description": "Persist a deeper financial question and prior conversation context for asynchronous read-only research. When the user explicitly asks to get back or report back later, save the question even when evidence is missing; the saved result can explain blocked sources. Do not replace that later-work request with only a present-tense query or refusal. Return immediately with a request ID. Stable request_key deduplicates retries. Only a generic completion notice goes to Tia's existing private outbox; retrieve details using research_get. No payments, transfers or external messages.",
         "inputSchema": schema({"request_key": text(120), "question": text(), "context": text(4000), "existing": {"type": "string", "enum": ["verify", "receipt"]}}, ["request_key", "question", "context"]),
         "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}},
        {"name": "research_get", "description": "Read one persisted CFO research request, its prior context, dated evidence and uncertainty. If its ID is unknown after a topic change, new call or restart, use request_id='latest' for a small identity/status lookup, then use the returned actual ID to read its question/context/results. Confirm the original question matches before cancellation or retry. Latest lookup alone contains no findings. Missing sources remain blocked; never claim an unavailable year-over-year comparison.",
         "inputSchema": schema({"request_id": text(32)}, ["request_id"]),
         "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}},
        {"name": "research_cancel", "description": "Cancel one CFO research request and suppress its undelivered generic completion notice. Does not cancel any financial obligation or transaction.",
         "inputSchema": schema({"request_id": text(32)}, ["request_id"]),
         "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}},
        {"name": "research_retry", "description": "Retry one blocked CFO research request after a source returns, preserving ID and prior context. No duplicate completion alert.",
         "inputSchema": schema({"request_id": text(32)}, ["request_id"]),
         "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}},
    ]


def validate(name, args):
    descriptor = next((t for t in tools() if t["name"] == name), None)
    if descriptor is None or not isinstance(args, dict):
        raise ValueError("Unknown tool or invalid arguments")
    s = descriptor["inputSchema"]
    if set(args) - set(s["properties"]) or set(s["required"]) - set(args):
        raise ValueError("Unexpected or missing arguments")
    for k, v in args.items():
        p = s["properties"][k]
        if not isinstance(v, str) or not p.get("minLength", 1) <= len(v) <= p.get("maxLength", 4000):
            raise ValueError("Invalid text argument")
        if "enum" in p and v not in p["enum"]:
            raise ValueError("Unsupported section")
    if "request_id" in args and not (name == "research_get" and args["request_id"] == "latest") and not re.fullmatch(r"[a-f0-9]{32}", args["request_id"]):
        raise ValueError("Invalid request ID")


def query(section):
    """Only fixed read commands. Never propagate command errors or environment."""
    # overview is the common dated evidence envelope; section-specific CLI
    # outputs intentionally omit coverage and sources.
    command = "overview"
    try:
        with tempfile.TemporaryFile() as output:
            # The CLI's main holds a writer lock through a full refresh. Its
            # pure query function reads the atomically replaced manifest without
            # that lock and needs no writes to the read-only source mount.
            read_code = "import runpy,json,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(m['query'](m['STATE'], 'overview')))"
            result = subprocess.run([sys.executable, "-c", read_code, DATA], stdout=output,
                                    stderr=subprocess.DEVNULL, timeout=TIMEOUT, check=False,
                                    env={**os.environ, "HOME": str(HOME)})
            output.seek(0)
            raw = output.read(LIMIT + 1)
        if result.returncode or len(raw) > LIMIT:
            raise ValueError("Invalid data response")
        value = json.loads(raw)
        if not isinstance(value, dict) or not all(k in value for k in ("as_of", "coverage", "sources")):
            raise ValueError("Missing evidence envelope")
        stamp = dt.datetime.fromisoformat(str(value["as_of"]).replace("Z", "+00:00"))
        age = (dt.datetime.now(dt.timezone.utc) - stamp).total_seconds()
        if age < -300:
            raise ValueError("Future observation")
        sources = value.get("sources", [])
        if isinstance(sources, dict):
            sources = list(sources.values())
        stale = age > 86400 or any(isinstance(s, dict) and s.get("stale") is True for s in sources)
        coverage = value.get("coverage", {})
        partial = isinstance(coverage, dict) and coverage.get("status") in ("partial", "missing", "degraded")
        uncertainty = ["Posted book amounts are not bank-available funds. Entities must remain separate; intercompany flows are not household income."]
        if stale:
            uncertainty.append("The observation or at least one source is stale. Do not describe stale inputs as current.")
        if section in ("plan", "scenario", "obligations"):
            uncertainty.append("This is underlying evidence only. No complete plan, scenario or obligation schedule is calculated by this endpoint. Do not invent missing figures or improvement drivers.")
        if section == "comparison":
            uncertainty.append("Use only returned matching period comparisons, their dates, basis and drivers. Unreconciled or no-data periods do not establish an improvement in household finances.")
        return {"status": "stale" if stale else "partial" if partial else "observed", "section": section,
                "retrieved_at": now(), "stale": stale, "uncertainty": uncertainty, "evidence": value}
    except (OSError, ValueError, TypeError, subprocess.TimeoutExpired):
        return {"status": "blocked", "section": section, "retrieved_at": now(),
                "uncertainty": ["Financial source unavailable, invalid or timed out. No figures verified."], "evidence": None}


@contextmanager
def db():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(ROOT, 0o700)
    connection = sqlite3.connect(ROOT / "research.sqlite", timeout=10)
    os.chmod(ROOT / "research.sqlite", 0o600)
    connection.row_factory = sqlite3.Row
    connection.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, request_key TEXT UNIQUE, question TEXT, context TEXT, status TEXT, created TEXT, result TEXT, notified INTEGER DEFAULT 0, alert_id TEXT)")
    connection.commit()
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def get_job(connection, identifier):
    row = connection.execute("SELECT * FROM jobs WHERE id=?", (identifier,)).fetchone()
    if row is None:
        raise ValueError("Unknown request ID")
    result = dict(row)
    result.pop("request_key")
    result.pop("alert_id")
    result.pop("notified")
    result["result"] = json.loads(result["result"]) if result["result"] else None
    result["kind"] = "cfo_research"
    result["guidance"] = "Persisted CFO research, not a call-bound job or task. Read this ID with cfo__research_get, cancel this research only with cfo__research_cancel, and retry blocked evidence with cfo__research_retry. Report the actual status. No financial actions."
    return result


def call(name, args):
    validate(name, args)
    if name == "query":
        return query(args["section"])
    with db() as c:
        if name == "research_start":
            identifier = hashlib.sha256(args["request_key"].encode()).hexdigest()[:32]
            c.execute("INSERT OR IGNORE INTO jobs(id,request_key,question,context,status,created) VALUES(?,?,?,?,?,?)",
                      (identifier, args["request_key"], args["question"], args["context"], "queued", now()))
            saved = c.execute("SELECT question,context FROM jobs WHERE id=?", (identifier,)).fetchone()
            if args.get("existing") == "receipt":
                job = get_job(c, identifier)
                return {key: job[key] for key in ("id", "status", "created", "kind", "guidance")}
            if (saved["question"], saved["context"]) != (args["question"], args["context"]):
                raise ValueError("Request key already belongs to different context")
        else:
            identifier = args["request_id"]
            if name == "research_get" and identifier == "latest":
                row = c.execute("SELECT id FROM jobs ORDER BY created DESC,id DESC LIMIT 1").fetchone()
                if row is None:
                    raise ValueError("No saved research request")
                job = get_job(c, row["id"])
                receipt = {key: job[key] for key in ("id", "status", "created", "kind", "guidance")}
                receipt["guidance"] += " This is identity/status only. Read the actual ID to confirm its original question and obtain context/results before a follow-up or control."
                return receipt
            job = get_job(c, identifier)
            if name == "research_cancel":
                c.execute("UPDATE jobs SET status='cancelled' WHERE id=?", (identifier,))
                row = c.execute("SELECT alert_id FROM jobs WHERE id=?", (identifier,)).fetchone()
                if row["alert_id"]:
                    (OUTBOX / "pending" / (row["alert_id"] + ".json")).unlink(missing_ok=True)
            elif name == "research_retry" and job["status"] == "blocked":
                c.execute("UPDATE jobs SET status='queued',result=NULL WHERE id=?", (identifier,))
        return get_job(c, identifier)


def notify(c, row):
    """Stable outbox ID closes the crash window between spool write and DB ack."""
    c.execute("BEGIN IMMEDIATE")
    row = c.execute("SELECT * FROM jobs WHERE id=?", (row["id"],)).fetchone()
    if row["notified"] or row["status"] == "cancelled":
        c.commit()
        return
    alert_id = row["alert_id"]
    if not alert_id:
        stamp = dt.datetime.fromisoformat(row["created"])
        alert_id = str(int(stamp.timestamp() * 1000)) + "-" + row["id"][:8]
        c.execute("UPDATE jobs SET alert_id=? WHERE id=?", (alert_id, row["id"]))
    pending, sent = OUTBOX / "pending", OUTBOX / "sent"
    pending.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not (sent / (alert_id + ".json")).exists() and not (pending / (alert_id + ".json")).exists():
        item = {"id": alert_id, "kind": "done", "pane": "", "space": "ai-setup", "agent": "CFO",
                "source": "report", "time": now(),
                "summary": "Your private research has an update. Request " + row["id"] + "."}
        fd, path = tempfile.mkstemp(prefix=".cfo-", dir=pending)
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(item, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(path, pending / (alert_id + ".json"))
        finally:
            Path(path).unlink(missing_ok=True)
    c.execute("UPDATE jobs SET notified=1 WHERE id=?", (row["id"],))
    c.commit()


def work_once():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(ROOT / "worker.lock", "a") as lock:
        os.chmod(ROOT / "worker.lock", 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        with db() as c:
            rows = c.execute("SELECT * FROM jobs WHERE status IN ('queued','running','complete','blocked') ORDER BY created").fetchall()
            for row in rows:
                if row["status"] in ("complete", "blocked"):
                    try:
                        notify(c, row)
                    except OSError:
                        c.rollback()
                        print("cfo: private notice unavailable; retaining for retry", file=sys.stderr, flush=True)
                    continue
                c.execute("UPDATE jobs SET status='running' WHERE id=? AND status IN ('queued','running')", (row["id"],))
                c.commit()
                evidence = {"overview": query("overview")}
                status = "blocked" if any(v["status"] != "observed" for v in evidence.values()) else "complete"
                result = {"as_of": now(), "evidence": evidence,
                          "uncertainty": ["This gathers authorized source evidence, not a completed tax or investment investigation. Use returned matching period calculations only. Missing tax and investment inputs remain blocked. No financial actions taken."]}
                c.execute("UPDATE jobs SET status=?,result=? WHERE id=? AND status='running'", (status, json.dumps(result), row["id"]))
                c.commit()
                row = c.execute("SELECT * FROM jobs WHERE id=?", (row["id"],)).fetchone()
                if row["status"] != "cancelled":
                    try:
                        notify(c, row)
                    except OSError:
                        c.rollback()
                        print("cfo: private notice unavailable; retaining for retry", file=sys.stderr, flush=True)


def sweep():
    while True:
        try:
            work_once()
        except (OSError, sqlite3.Error):
            pass
        time.sleep(2)


def rpc(message):
    method = message.get("method")
    if method == "initialize":
        return {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "cfo", "version": "1.0.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": tools()}
    if method == "tools/call":
        p = message.get("params", {})
        try:
            result = call(p.get("name"), p.get("arguments", {}))
            return {"content": [{"type": "text", "text": json.dumps(result)}], "isError": False}
        except (ValueError, OSError, sqlite3.Error):
            return {"content": [{"type": "text", "text": "CFO request rejected: invalid input, conflicting request key, unknown request or unavailable private storage."}], "isError": True}
    raise ValueError("Unknown method")


def respond(message):
    if not isinstance(message, dict) or "id" not in message:
        return
    response = {"jsonrpc": "2.0", "id": message["id"]}
    try:
        response["result"] = rpc(message)
    except ValueError:
        response["error"] = {"code": -32601, "message": "Method not found"}
    with WRITE_LOCK:
        print(json.dumps(response), flush=True)


def main():
    os.umask(0o077)
    threading.Thread(target=sweep, daemon=True).start()
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for line in sys.stdin:
            try:
                message = json.loads(line)
                if len(line) > 16384 and isinstance(message, dict) and "id" in message:
                    with WRITE_LOCK:
                        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32602, "message": "Request too large"}}), flush=True)
                    continue
                pool.submit(respond, message)
            except ValueError:
                pass


if __name__ == "__main__":
    main()
