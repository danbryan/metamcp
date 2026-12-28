# Private CFO bridge

Source for AI-863 and AI-865. `cfo_mcp.py` is a standard-library stdio MCP server.
The bare-metal gateway ConfigMap carries an exact copy of this file. Its database
row is installed idempotently by `python3 register.py`, after a private Postgres
backup. Only Full, Operations, AI-Setup and their interactive-agent mirrors gain
these tools. Restricted factory identities are not changed.

`query` accepts a fixed section enum, never a command, SQL, entity override or
financial action. All thirteen installed stored reads are supported: overview,
coverage, cash, spending, wealth, tax, risks, sources, health, transactions,
obligations, reconciliation and producer_health. Legacy cash_flow, comparison,
plan and scenario names remain accepted. Stored conditional cash subsets are
returned when the installed reader supplies them, with assumptions, dated missing
dependencies and separate accounts. They are not complete forecasts, spendable
surplus or payment clearance; exclusive card alternatives are never two payments. Legal entities, dates, coverage, source
references and per-account bank observations remain intact. Unknown forecasts,
valuation/performance and tax inputs never become invented figures.

The deployed cfo-data CLI's main holds a writer lock through a complete refresh.
To keep spontaneous questions responsive, the bridge imports that same executable
in an isolated bounded Python child and calls its existing pure `query` function
for the overview and selected stored section. Manifest bytes must remain stable
across both reads, with one retry; differing read epochs are rejected. This never
invokes refresh/check/backup/restore and needs no writes. Code and financial observations
are mounted read-only. This is a deliberate integration adaptation to the CLI
entry point, not a copied calculation. If that function contract changes, queries
fail closed. The entire immutable CLI/sibling-module release is mounted together,
not a lone executable. The gateway requires no copied QBO credentials.

The response retains the original overview in `evidence` and the actual selected
native wrapper in `read`. Overview aliases use `read_is_evidence=true` and a null
`read`, so the envelope is not duplicated. Overview and selected read each have
a separate 2 MiB bound. A missing selected payload retains dated evidence with
partial status; incompatible schemas or unstable reads are blocked. Explicit
nested stale, unknown and incomplete quality remains conservative.

`verify_installed.py --data <immutable-release>/cfo-data` compares all thirteen
actual reads against the bridge without collecting sources or printing amounts,
account names or private source payloads. It emits only schema/status/count
acceptance evidence.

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
`--mac-offline --voice` adds a per-test Mac-unreachable alias, tailnet/LAN deny
policy and actual installed-section questions before the restart/private-card
journey. It never turns off the real Mac or uses real push credentials. Physical
phone UI, microphone and APNs are not inferred from this signed-client proof.
`--scenario-reader <release>/cfo-data` evaluates invented inputs with the installed
pure calculator and exercises all thirteen native reads plus four conditional
subsets, missing accounts/deposits/earmarks and stale openings. Semantic answers
are saved separately for explicit review, not inferred from successful transport.
The Tia host must retain the bounded CFO JSON whole rather than use generic JSON
row compaction, which can erase scenario IDs and all account rows.

Rollback: disable only the CFO server mappings or revert its ConfigMap/tool
metadata through scoped cluster-apply. Preserve the private research database,
financial observations and a compatible whole-reader bundle. Do not repin the
obsolete 086a212 reader against the new explicit-null forecast packet. Do not
restore the whole gateway database over unrelated changes.
