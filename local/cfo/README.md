# Private CFO bridge

Source for AI-863 and AI-865. `cfo_mcp.py` is a standard-library stdio MCP server.
The bare-metal gateway ConfigMap carries an exact copy of this file. Its database
row is installed idempotently by `python3 register.py`, after a private Postgres
backup. Only Full, Operations, AI-Setup and their interactive-agent mirrors gain
these tools. Restricted factory identities are not changed.

`query` accepts a fixed section enum, never a command, SQL, entity override or
financial action. It reuses cfo-data's complete dated overview, preserving legal
entity separation, coverage, comparison periods, posted basis and source refs.
Unsupported plans, scenarios, available cash and tax/wealth inputs remain unknown.

The deployed cfo-data CLI's main holds a writer lock through a complete refresh.
To keep spontaneous questions responsive, the bridge imports that same executable
in an isolated bounded Python child and calls its existing pure `query(STATE,
'overview')` function. This reads the atomically replaced manifest, never invokes
refresh/check/backup/restore and needs no writes. Code and financial observations
are mounted read-only. This is a deliberate integration adaptation to the CLI
entry point, not a copied calculation. If that function contract changes, queries
fail closed. The gateway requires no copied QBO credentials.

Research stores the original question/context in private SQLite on the persistent
gateway home. Multiple stdio sessions share a process lock; interrupted running
jobs resume on the next connected server. Partial, stale and missing observations
leave research blocked and retryable. This is evidence collection for Tia to
interpret, not an autonomous tax or investment analyst. It cannot fill missing
source coverage or create a valid investment-performance comparison from books.

The optional `research_start` receipt mode returns only ID, status, creation
metadata and static research-kind/control guidance. It never returns the saved
question, context or financial results. The record is persisted CFO research, not
a native call-bound task. Strict question/context verification remains the default.

`research_get` also accepts the single fixed selector `latest`. This is a
read-only identity/status lookup with the same small five-field receipt. It
returns no question, context or findings. Read the actual ID to confirm the
original question and retrieve private results. Cancellation and retry reject
`latest` and always require an actual ID. Follow-ups need no host history cache.

Only one generic outbox item per request is written to the existing shared Tia
outbox. Its deterministic ID survives a crash between spool and DB commit. No
figures, question text or evidence links enter generic notices. Details stay in
`research_get`, including after restart. Cancellation removes a not-yet-consumed
notice. It cannot retract a card already accepted by Tia. Retry preserves the
request and never creates a second notification. A failed outbox cannot stop
later evidence jobs; its notice remains retryable. No production research request
is needed for deployment verification.

Tests: `python3 -m unittest discover -s local/cfo -v`.
Scratch signed-phone and silent streamed-speech proof lives in Tia's
`deploy/cfo-harness/prove.py`. Use synthetic data only for research tests.

Rollback: disable only the CFO server mappings and roll back its ConfigMap and
mounts through cluster-apply. Preserve the private research database and source
observations. Do not restore the whole gateway database over unrelated changes.
