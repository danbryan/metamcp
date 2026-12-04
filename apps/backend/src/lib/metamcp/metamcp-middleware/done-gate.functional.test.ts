import { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearDoneGateCache,
  createDoneGateCallToolMiddleware,
  DEFAULT_TEMPLATE_TITLES,
  descriptionHash,
  DoneGateConfig,
  doneGateConfigFromEnv,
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
const linear = (iss = issue(), comments: string[] = []) =>
  vi.fn(async (req: CallToolRequest) => {
    switch (req.params.name) {
      case "linear__list_workflow_states":
        return text({ states: STATES, pageInfo: { hasNextPage: false } });
      case "linear__get_issue":
        return text({ issue: iss });
      case "linear__get_issue_comments":
        return text({ comments: comments.map((body) => ({ body })) });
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
