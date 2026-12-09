import { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isRefused } from "./access-log.functional";
import {
  clearDoneGateCache,
  createDoneGateCallToolMiddleware,
  DEFAULT_TEMPLATE_TITLES,
  descriptionHash,
  DoneGateConfig,
  doneGateConfigFromEnv,
  isJudgeCaller,
  markerTemplated,
  readVerdicts,
  signPayload,
} from "./done-gate.functional";
import {
  CallToolHandler,
  MetaMCPHandlerContext,
} from "./functional-middleware";

const KEY = "test-key-not-a-secret";
const context: MetaMCPHandlerContext = {
  namespaceUuid: "ns-1",
  sessionId: "sess-1",
};
const STATES = [
  { id: "st-done", name: "Done", type: "completed" },
  { id: "st-review", name: "In Review", type: "started" },
  { id: "st-cancel", name: "Canceled", type: "canceled" },
];
const DESC = "- [x] Pull statements https://drive.google.com/x";

const issue = (over: Record<string, unknown> = {}) => ({
  id: "uuid-717",
  identifier: "OPS-717",
  title: "2026-11: Monthly Payments & Payables",
  description: DESC,
  team: { id: "team-ops", key: "OPS" },
  ...over,
});

const verdictComment = (over: Record<string, unknown> = {}, key = KEY) => {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      issue: "uuid-717",
      ident: "OPS-717",
      desc_sha256: descriptionHash(DESC),
      verdict: "pass",
      judged_at: "2026-12-04T12:00:00+00:00",
      failing: [],
      ...over,
    }),
  ).toString("base64url");
  return `**Ops judge verdict**\n\`ops-verdict:v1:${payload}:${signPayload(payload, key)}\``;
};

const config = (over: Partial<DoneGateConfig> = {}): DoneGateConfig => ({
  mode: "enforce",
  key: KEY,
  teams: ["OPS"],
  titles: DEFAULT_TEMPLATE_TITLES,
  ...over,
});

const text = (o: unknown) => ({
  content: [{ type: "text", text: `Done.\n${JSON.stringify(o)}` }],
});

// A Linear backend: answers the gate's own reads, records the real update.
// A comment is a body string, or the full shape Linear returns.
type FakeComment = string | Record<string, unknown>;
const linear = (iss = issue(), comments: FakeComment[] = []) =>
  vi.fn(async (req: CallToolRequest) => {
    switch (req.params.name) {
      case "linear__list_workflow_states":
        return text({ states: STATES, pageInfo: { hasNextPage: false } });
      case "linear__get_issue":
        return text({ issue: iss });
      case "linear__get_issue_comments":
        return text({
          comments: comments.map((c) =>
            typeof c === "string" ? { body: c } : c,
          ),
        });
      default:
        return { content: [{ type: "text", text: "updated" }] };
    }
  });

const toDone = (stateId = "st-done", ids = ["OPS-717"], extra = {}) =>
  ({
    method: "tools/call",
    params: {
      name: "linear__bulk_update_issues",
      arguments: { issueIds: ids, update: { stateId, ...extra } },
    },
  }) as CallToolRequest;

const updated = (h: ReturnType<typeof linear>) =>
  h.mock.calls.some((c) => c[0].params.name === "linear__bulk_update_issues");

const gate = (cfg: DoneGateConfig) => (h: unknown) =>
  createDoneGateCallToolMiddleware(cfg)(h as CallToolHandler);

afterEach(() => {
  clearDoneGateCache();
  vi.clearAllMocks();
});

describe("done gate", () => {
  it("lets Done through with a passing verdict for the current description", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("refuses Done with a failing verdict and lists the failing boxes", async () => {
    const h = linear(issue(), [
      verdictComment({
        verdict: "fail",
        failing: [
          {
            id: "drive-pdf",
            verdict: "fail",
            reasons: ["missing Drive file Statements/x.pdf"],
          },
        ],
      }),
    ]);
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBe(true);
    const msg = (r.content[0] as { text: string }).text;
    expect(msg).toContain("is FAIL");
    expect(msg).toContain(
      "drive-pdf (fail): missing Drive file Statements/x.pdf",
    );
    expect(msg).toContain("In Review (stateId st-review)");
    expect(updated(h)).toBe(false);
  });

  it("refuses a stale verdict once the description changed", async () => {
    const h = linear(issue({ description: `${DESC}\n- [x] another box` }), [
      verdictComment(),
    ]);
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain(
      "description changed",
    );
    expect(updated(h)).toBe(false);
  });

  it("judges the description the same call is writing", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(config())(h)(
      toDone("st-done", ["OPS-717"], { description: "rewritten" }),
      context,
    );
    expect(r.isError).toBe(true);
  });

  it("refuses with no verdict, and ignores forged or other-ticket verdicts", async () => {
    const forged = verdictComment({}, "agent-guess");
    const other = verdictComment({ issue: "uuid-999", ident: "OPS-999" });
    const h = linear(issue(), [forged, other]);
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain(
      "no judge verdict yet",
    );
  });

  it("passes non-OPS teams through untouched", async () => {
    const h = linear(
      issue({ identifier: "INF-5", team: { id: "t", key: "INF" } }),
    );
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("passes OPS tickets with no template through untouched", async () => {
    const h = linear(issue({ title: "Renew registered agent" }));
    const r = await gate(config())(h)(toDone(), context);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("passes Canceled and In Review through without reading the issue", async () => {
    for (const st of ["st-cancel", "st-review"]) {
      const h = linear();
      const r = await gate(config())(h)(toDone(st), context);
      expect(r.isError).toBeUndefined();
      expect(h.mock.calls.map((c) => c[0].params.name)).not.toContain(
        "linear__get_issue",
      );
    }
  });

  it("passes other tools and updates without a state through", async () => {
    const h = linear();
    const g = gate(config())(h);
    await g(
      {
        method: "tools/call",
        params: { name: "linear__create_comment", arguments: { body: "x" } },
      } as CallToolRequest,
      context,
    );
    await g(
      {
        method: "tools/call",
        params: {
          name: "linear__bulk_update_issues",
          arguments: { issueIds: ["OPS-717"], update: { priority: 2 } },
        },
      } as CallToolRequest,
      context,
    );
    expect(h).toHaveBeenCalledTimes(2);
  });

  it("report-only logs but never refuses", async () => {
    const h = linear(issue(), []);
    const r = await gate(config({ mode: "report" }))(h)(toDone(), context);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("fails open in report-only and closed in enforce when the verdict store is unreachable", async () => {
    const down = vi.fn(async (req: CallToolRequest) =>
      req.params.name === "linear__bulk_update_issues"
        ? { content: [{ type: "text", text: "updated" }] }
        : {
            content: [{ type: "text", text: "Linear unreachable" }],
            isError: true,
          },
    );
    const report = await gate(config({ mode: "report" }))(down)(
      toDone(),
      context,
    );
    expect(report.isError).toBeUndefined();
    clearDoneGateCache();
    const enforce = await gate(config())(down)(toDone(), context);
    expect(enforce.isError).toBe(true);
    expect((enforce.content[0] as { text: string }).text).toContain(
      "In Review",
    );
  });

  it("refuses the whole bulk call when one templated issue lacks a pass", async () => {
    const h = vi.fn(async (req: CallToolRequest) => {
      const a = req.params.arguments as Record<string, string>;
      if (req.params.name === "linear__list_workflow_states")
        return text({ states: STATES, pageInfo: { hasNextPage: false } });
      if (req.params.name === "linear__get_issue")
        return text({
          issue: a.id === "OPS-1" ? issue({ title: "Ad hoc" }) : issue(),
        });
      if (req.params.name === "linear__get_issue_comments")
        return text({ comments: [] });
      return { content: [{ type: "text", text: "updated" }] };
    });
    const r = await gate(config())(h)(
      toDone("st-done", ["OPS-1", "OPS-717"]),
      context,
    );
    expect(r.isError).toBe(true);
    expect(h.mock.calls.map((c) => c[0].params.name)).not.toContain(
      "linear__bulk_update_issues",
    );
  });

  it("is off, report or enforce from the environment, report by default", () => {
    expect(doneGateConfigFromEnv({}).mode).toBe("report");
    expect(doneGateConfigFromEnv({ OPS_DONE_GATE_MODE: "enforce" }).mode).toBe(
      "enforce",
    );
    expect(doneGateConfigFromEnv({ OPS_DONE_GATE_MODE: "off" }).mode).toBe(
      "off",
    );
    expect(
      doneGateConfigFromEnv({ OPS_DONE_GATE_TITLES: "A|B" }).titles,
    ).toEqual(["A", "B"]);
  });

  it("reads only correctly signed verdict lines", () => {
    expect(readVerdicts([verdictComment()], KEY)).toHaveLength(1);
    expect(readVerdicts([verdictComment()], "wrong")).toHaveLength(0);
  });
});

describe("done gate judge keys", () => {
  const JUDGE_UUID = "66666666-6666-4666-8666-666666666666";
  const judgeCtx: MetaMCPHandlerContext = {
    ...context,
    clientMethod: "api_key",
    clientName: "ops-judge",
    clientId: JUDGE_UUID,
    clientRole: "judge",
  };
  const workerCtx: MetaMCPHandlerContext = {
    ...context,
    clientMethod: "api_key",
    clientName: "ops-worker",
    clientId: "77777777-7777-4777-8777-777777777777",
    clientRole: "worker",
  };
  const judged = (over: Partial<DoneGateConfig> = {}) =>
    config({ judgeKeys: ["ops-judge"], ...over });

  it("lets the judge key set Done with a passing verdict", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(judged())(h)(toDone(), judgeCtx);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("still holds the judge key to the verdict", async () => {
    const h = linear(issue(), []);
    const r = await gate(judged())(h)(toDone(), judgeCtx);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain(
      "no judge verdict yet",
    );
  });

  it("refuses a worker key even with a passing signed verdict, and marks it refused", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(judged())(h)(toDone(), workerCtx);
    expect(r.isError).toBe(true);
    expect(isRefused(r)).toBe(true);
    const msg = (r.content[0] as { text: string }).text;
    expect(msg).toContain("only the judge may move it to a completed state");
    expect(msg).toContain('key "ops-worker" (role worker)');
    expect(msg).toContain("In Review (stateId st-review)");
    expect(updated(h)).toBe(false);
    // A non-judge is refused without reading verdict comments.
    expect(h.mock.calls.map((c) => c[0].params.name)).not.toContain(
      "linear__get_issue_comments",
    );
  });

  it("refuses an unidentified caller and an OAuth user whose name matches", async () => {
    for (const ctx of [
      context,
      { ...context, clientMethod: "oauth" as const, clientName: "ops-judge" },
    ]) {
      clearDoneGateCache();
      const h = linear(issue(), [verdictComment()]);
      const r = await gate(judged())(h)(toDone(), ctx);
      expect(r.isError).toBe(true);
      expect(updated(h)).toBe(false);
    }
  });

  it("only logs a worker's Done in report mode", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(judged({ mode: "report" }))(h)(toDone(), workerCtx);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("leaves untemplated tickets and non-Done moves open to workers", async () => {
    const adHoc = linear(issue({ title: "Renew registered agent" }));
    expect(
      (await gate(judged())(adHoc)(toDone(), workerCtx)).isError,
    ).toBeUndefined();
    const review = linear(issue(), []);
    expect(
      (await gate(judged())(review)(toDone("st-review"), workerCtx)).isError,
    ).toBeUndefined();
    expect(updated(review)).toBe(true);
  });

  it("keeps today's behaviour when no judge keys are set", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(config())(h)(toDone(), workerCtx);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
    expect(isJudgeCaller(context, { judgeKeys: null })).toBe(true);
    expect(isJudgeCaller(context, {})).toBe(true);
  });

  it("matches a judge by key name or key uuid", () => {
    expect(isJudgeCaller(judgeCtx, { judgeKeys: [JUDGE_UUID] })).toBe(true);
    expect(isJudgeCaller(judgeCtx, { judgeKeys: ["ops-judge"] })).toBe(true);
    expect(isJudgeCaller(workerCtx, { judgeKeys: ["ops-judge"] })).toBe(false);
  });

  it("reads OPS_DONE_GATE_JUDGE_KEYS as a comma list, unset or blank as none", () => {
    expect(doneGateConfigFromEnv({}).judgeKeys).toBeNull();
    expect(
      doneGateConfigFromEnv({ OPS_DONE_GATE_JUDGE_KEYS: " , " }).judgeKeys,
    ).toBeNull();
    expect(
      doneGateConfigFromEnv({ OPS_DONE_GATE_JUDGE_KEYS: "ops-judge, judge 2" })
        .judgeKeys,
    ).toEqual(["ops-judge", "judge 2"]);
  });
});

// Rename-then-close: a templated ticket keeps what the gate recognises it by.
describe("done gate protected fields", () => {
  const judgeCtx: MetaMCPHandlerContext = {
    ...context,
    clientMethod: "api_key",
    clientName: "ops-judge",
  };
  const workerCtx: MetaMCPHandlerContext = {
    ...context,
    clientMethod: "api_key",
    clientName: "ops-worker",
  };
  const judged = (over: Partial<DoneGateConfig> = {}) =>
    config({ judgeKeys: ["ops-judge"], ...over });
  // What prepare_month.py writes: the template heading, then the closing section.
  const MARKED =
    "## Monthly Payments & Payables\n\nOwner: Dan | Due by: calendar day 8\n\n- [ ] Pay bills";
  const call = (name: string, args: Record<string, unknown>) =>
    ({
      method: "tools/call",
      params: { name, arguments: args },
    }) as CallToolRequest;
  const bulk = (update: Record<string, unknown>, ids = ["OPS-717"]) =>
    call("linear__bulk_update_issues", { issueIds: ids, update });
  const wrote = (h: ReturnType<typeof linear>, name: string) =>
    h.mock.calls.some((c) => c[0].params.name === name);
  const refusedText = (r: { content: unknown[] }) =>
    (r.content[0] as { text: string }).text;

  it("refuses a rename that drops the monthly title, in bulk, single and save calls", async () => {
    for (const req of [
      bulk({ title: "Payables done" }),
      call("linear__update_issue", { id: "OPS-717", title: "Payables done" }),
      call("linear__save_issue", { id: "OPS-717", title: "Payables done" }),
    ]) {
      clearDoneGateCache();
      const h = linear(issue({ description: MARKED }));
      const r = await gate(judged())(h)(req, workerCtx);
      expect(r.isError).toBe(true);
      expect(isRefused(r)).toBe(true);
      expect(refusedText(r)).toContain('renames it to "Payables done"');
      expect(h).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses a rename to another prefix even when the template text stays", async () => {
    const h = linear(issue({ description: MARKED }));
    const r = await gate(judged())(h)(
      bulk({ title: "2026-11 Monthly Payments & Payables" }),
      workerCtx,
    );
    expect(r.isError).toBe(true);
    expect(updated(h)).toBe(false);
  });

  it("refuses a move out of OPS, a trash and a delete", async () => {
    const cases: Array<[CallToolRequest, string]> = [
      [bulk({ teamId: "team-inf" }), "moves it out of the OPS team"],
      [bulk({ trashed: true }), "moves it to the trash"],
      [call("linear__delete_issue", { id: "OPS-717" }), "deletes it"],
      [call("linear__delete_issues", { ids: ["OPS-717"] }), "deletes it"],
    ];
    for (const [req, why] of cases) {
      clearDoneGateCache();
      const h = linear();
      const r = await gate(judged())(h)(req, workerCtx);
      expect(r.isError).toBe(true);
      expect(refusedText(r)).toContain(why);
      expect(h).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses rename and Done in the same call, judging the ticket it was", async () => {
    const h = linear(issue(), [verdictComment()]);
    const r = await gate(judged())(h)(
      toDone("st-done", ["OPS-717"], { title: "Payables" }),
      workerCtx,
    );
    expect(r.isError).toBe(true);
    const msg = refusedText(r);
    expect(msg).toContain('renames it to "Payables"');
    expect(msg).toContain("only the judge may move it to a completed state");
    expect(updated(h)).toBe(false);
  });

  it("still gates Done on a ticket renamed earlier, by its template text", async () => {
    const h = linear(issue({ title: "Payables done", description: MARKED }));
    const r = await gate(judged())(h)(toDone(), workerCtx);
    expect(r.isError).toBe(true);
    expect(refusedText(r)).toContain("only the judge may move it");
  });

  it("refuses stripping the template text from a ticket already renamed", async () => {
    const h = linear(issue({ title: "Payables done", description: MARKED }));
    const r = await gate(judged())(h)(
      bulk({ description: "- [x] Pay bills" }),
      workerCtx,
    );
    expect(r.isError).toBe(true);
    expect(refusedText(r)).toContain("removes the template heading");
  });

  it("allows ordinary edits: description, comments, due date, a month fix in the title", async () => {
    const reqs = [
      bulk({ description: MARKED.replace("- [ ]", "- [x]") }),
      bulk({
        description: "- [x] Pay bills, evidence https://drive.google.com/x",
      }),
      call("linear__create_comment", { issueId: "OPS-717", body: "Paid." }),
      bulk({ dueDate: "2026-12-12" }),
      bulk({ title: "2026-12: Monthly Payments & Payables" }),
      bulk({
        title: "2026-11: Monthly Payments & Payables",
        stateId: "st-review",
      }),
    ];
    for (const req of reqs) {
      clearDoneGateCache();
      const h = linear(issue({ description: MARKED }));
      const r = await gate(judged())(h)(req, workerCtx);
      expect(r.isError).toBeUndefined();
      expect(wrote(h, req.params.name)).toBe(true);
    }
  });

  it("leaves untemplated tickets open to renames, moves and deletes", async () => {
    for (const req of [
      bulk({ title: "Something else", teamId: "team-inf" }),
      call("linear__delete_issue", { id: "OPS-900" }),
    ]) {
      const h = linear(
        issue({ title: "Renew registered agent", description: "notes" }),
      );
      const r = await gate(judged())(h)(req, workerCtx);
      expect(r.isError).toBeUndefined();
    }
  });

  it("lets the judge key rename, and only logs in report mode", async () => {
    const j = linear();
    expect(
      (await gate(judged())(j)(bulk({ title: "x" }), judgeCtx)).isError,
    ).toBeUndefined();
    expect(j).toHaveBeenCalledTimes(1);
    const w = linear();
    const r = await gate(judged({ mode: "report" }))(w)(
      bulk({ title: "x" }),
      workerCtx,
    );
    expect(r.isError).toBeUndefined();
    expect(updated(w)).toBe(true);
  });

  it("guards every caller when no judge keys are set", async () => {
    const h = linear();
    const r = await gate(config())(h)(bulk({ title: "x" }), judgeCtx);
    expect(r.isError).toBe(true);
  });

  it("recognises the generator's template text, not look-alikes", () => {
    const cfg = { titles: DEFAULT_TEMPLATE_TITLES };
    expect(markerTemplated(MARKED, cfg)).toBe(true);
    expect(
      markerTemplated(
        "## Payroll\n\n- [ ] Run payroll\n\n## Closing this ticket\n",
        cfg,
      ),
    ).toBe(true);
    expect(
      markerTemplated(
        "## 2026-12 Monthly Operations\n\nParent ticket for recurring monthly financial-close tasks.\n",
        cfg,
      ),
    ).toBe(true);
    expect(
      markerTemplated(
        "## Coinbase Monthly Sync (all 5 entities)\n\nOwner: Dan | Coverage: full ticket month",
        cfg,
      ),
    ).toBe(true);
    // An ad hoc ticket opening with a template heading, and the prep ticket.
    expect(markerTemplated("## Payroll\n\nOne-off fix.", cfg)).toBe(false);
    expect(
      markerTemplated(
        "## Prepare 2026-12 Operations\n\nOwner: Dan\n\n## Closing this ticket",
        cfg,
      ),
    ).toBe(false);
    expect(
      markerTemplated(
        "## Monthly Security Audit\n\nOwner: Dan | Coverage: 2026-12",
        cfg,
      ),
    ).toBe(false);
  });
});

// Dan overrules the judge with his own comment.
describe("done gate override", () => {
  const DAN = "0fc0fdcd-c006-4d6b-b32d-f28454d17d6e";
  const workerCtx: MetaMCPHandlerContext = {
    ...context,
    clientMethod: "api_key",
    clientName: "ops-worker",
  };
  const withOverride = (over: Partial<DoneGateConfig> = {}) =>
    config({ judgeKeys: ["ops-judge"], overrideUsers: [DAN], ...over });
  const failing = verdictComment({
    verdict: "fail",
    judged_at: "2026-12-04T12:00:00+00:00",
  });
  const said = (body: string, at: string, user: Record<string, unknown>) => ({
    body,
    createdAt: at,
    user,
  });
  const dan = { id: DAN, name: "Dan Bryan", email: "dan@example.com" };

  it("lets any caller close on Dan's override newer than the failing verdict", async () => {
    const h = linear(issue(), [
      said(
        "override: the judge cannot read this portal",
        "2026-12-04T13:00:00Z",
        dan,
      ),
      failing,
    ]);
    const r = await gate(withOverride())(h)(toDone(), workerCtx);
    expect(r.isError).toBeUndefined();
    expect(updated(h)).toBe(true);
  });

  it("ignores an override older than the newest failure", async () => {
    for (const later of [
      verdictComment({
        verdict: "fail",
        judged_at: "2026-12-04T14:00:00+00:00",
      }),
      said("Judge: not done yet.\n- box", "2026-12-04T14:00:00Z", {
        id: "judge-app",
      }),
    ]) {
      clearDoneGateCache();
      const h = linear(issue(), [
        later,
        said("Override: close it", "2026-12-04T13:00:00Z", dan),
        failing,
      ]);
      const r = await gate(withOverride())(h)(toDone(), workerCtx);
      expect(r.isError).toBe(true);
      expect(updated(h)).toBe(false);
    }
  });

  it("checks the author by user id, never the name, and never an app comment", async () => {
    for (const c of [
      said("Override: close it", "2026-12-04T13:00:00Z", {
        id: "someone-else",
        name: "Dan Bryan",
      }),
      said("Override: close it", "2026-12-04T13:00:00Z", {
        id: DAN,
        email: "x@oauthapp.linear.app",
      }),
      {
        ...said("Override: close it", "2026-12-04T13:00:00Z", dan),
        botActor: { id: "app" },
      },
      {
        ...said("Override: close it", "2026-12-04T13:00:00Z", dan),
        onBehalfOf: { id: DAN },
      },
      said("I override this: close it", "2026-12-04T13:00:00Z", dan),
    ]) {
      clearDoneGateCache();
      const h = linear(issue(), [c, failing]);
      const r = await gate(withOverride())(h)(toDone(), workerCtx);
      expect(r.isError).toBe(true);
    }
  });

  // OPS-852, 2026-12-08: the gateway's Linear tools are really `linear_<name>`, exposed as `<name>` by override.
  // A worker called `linear__save_issue`, which no namespace has, so it reached the gate unmapped and the gate's own
  // read went to `linear__get_issue`, which the server does not have either: "could not check ... Unknown tool".
  const realNames = (iss = issue(), comments: FakeComment[] = []) => {
    const inner = linear(iss, comments);
    return vi.fn(async (req: CallToolRequest) => {
      const name = req.params.name;
      if (!name.startsWith("linear__linear_")) {
        if (name === "linear__save_issue" || name.startsWith("linear__"))
          throw new Error(`Unknown tool: ${name}`);
      }
      return inner({
        ...req,
        params: {
          ...req.params,
          name: name.replace("linear__linear_", "linear__"),
        },
      } as CallToolRequest);
    });
  };
  const saveIssue = (args: Record<string, unknown>) =>
    ({
      method: "tools/call",
      params: { name: "linear__save_issue", arguments: args },
    }) as CallToolRequest;

  it("checks a call to a tool the server lacks under the real names, then lets the server answer", async () => {
    const h = realNames(issue(), [verdictComment()]);
    const r = await gate(config())(h)(
      saveIssue({ id: "OPS-717", stateId: "st-done" }),
      context,
    ).catch((e: Error) => ({ thrown: e.message }));
    expect(r).toEqual({ thrown: "Unknown tool: linear__save_issue" });
    const names = h.mock.calls.map((c) => c[0].params.name);
    expect(names).toContain("linear__linear_get_issue");
    expect(names).toContain("linear__linear_list_workflow_states");
  });

  it("still refuses a misnamed close of a templated ticket with no verdict", async () => {
    const h = realNames(issue(), []);
    const r = await gate(config())(h)(
      saveIssue({ id: "OPS-717", stateId: "st-done" }),
      context,
    );
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).not.toContain("could not check");
  });

  it("keeps the gate's reads working when the caller used the real name", async () => {
    const h = realNames(issue(), [verdictComment()]);
    const r = await gate(config())(h)(
      {
        method: "tools/call",
        params: {
          name: "linear__linear_bulk_update_issues",
          arguments: { issueIds: ["OPS-717"], update: { stateId: "st-done" } },
        },
      } as CallToolRequest,
      context,
    );
    expect(r.isError).toBeUndefined();
  });

  it("honours no override when no override users are configured", async () => {
    const h = linear(issue(), [
      said("Override: close it", "2026-12-04T13:00:00Z", dan),
    ]);
    const r = await gate(withOverride({ overrideUsers: null }))(h)(
      toDone(),
      workerCtx,
    );
    expect(r.isError).toBe(true);
  });

  it("matches Override: in any case, with no verdict at all", async () => {
    const h = linear(issue(), [
      said("  OVERRIDE: Dan checked it himself", "2026-12-04T13:00:00Z", dan),
    ]);
    const r = await gate(withOverride())(h)(toDone(), workerCtx);
    expect(r.isError).toBeUndefined();
  });

  it("reads OPS_DONE_GATE_OVERRIDE_USERS as a comma list", () => {
    expect(doneGateConfigFromEnv({}).overrideUsers).toBeNull();
    expect(
      doneGateConfigFromEnv({ OPS_DONE_GATE_OVERRIDE_USERS: ` ${DAN} ,` })
        .overrideUsers,
    ).toEqual([DAN]);
  });
});
