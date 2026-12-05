import { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CallToolHandler,
  MetaMCPHandlerContext,
} from "./functional-middleware";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/utils/logger", () => ({ default: loggerMock }));

const {
  accessLogEnabledFromEnv,
  createAccessLogCallToolMiddleware,
  formatAccessLine,
  markRefused,
  targetFromArgs,
} = await import("./access-log.functional");

const context: MetaMCPHandlerContext = {
  namespaceUuid: "33333333-3333-4333-8333-333333333333",
  sessionId: "sess-1",
  clientMethod: "api_key",
  clientName: "ops worker",
  clientId: "77777777-7777-4777-8777-777777777777",
  clientRole: "worker",
  endpointName: "ops-worker",
};

const call = (name: string, args: Record<string, unknown> = {}) =>
  ({
    method: "tools/call",
    params: { name, arguments: args },
  }) as CallToolRequest;

const lines = () => loggerMock.info.mock.calls.map((c) => String(c[0]));

/** Parse one logfmt line the way Loki's `| logfmt` would. */
const parse = (line: string) => {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
    out[m[1]] = m[2].startsWith('"') ? JSON.parse(m[2]) : m[2];
  }
  return out;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("access log middleware", () => {
  it("writes one info line per call with who, where, what and how it went", async () => {
    const handler = vi.fn(async () => ({
      content: [{ type: "text", text: "secret body" }],
    }));
    const mw = createAccessLogCallToolMiddleware(true)(
      handler as unknown as CallToolHandler,
    );
    await mw(
      call("linear__update_issue", {
        id: "OPS-717",
        description: "password=hunter2 and a long body",
      }),
      context,
    );

    expect(lines()).toHaveLength(1);
    const line = lines()[0];
    expect(line).not.toContain("\n");
    expect(line.startsWith("event=mcp_audit ")).toBe(true);
    const f = parse(line);
    expect(f).toMatchObject({
      key: "ops worker",
      role: "worker",
      method: "api_key",
      endpoint: "ops-worker",
      namespace: context.namespaceUuid,
      server: "linear",
      tool: "update_issue",
      target: "OPS-717",
      outcome: "ok",
    });
    expect(Number.isNaN(Date.parse(f.ts))).toBe(false);
    expect(Number(f.duration_ms)).toBeGreaterThanOrEqual(0);
    // Argument bodies and results never reach the line.
    expect(line).not.toContain("hunter2");
    expect(line).not.toContain("secret body");
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("reports error for an isError result and for a thrown error", async () => {
    const failing = createAccessLogCallToolMiddleware(true)((async () => ({
      content: [{ type: "text", text: "nope" }],
      isError: true,
    })) as CallToolHandler);
    await failing(call("linear__get_issue", { id: "OPS-1" }), context);

    const throwing = createAccessLogCallToolMiddleware(true)((async () => {
      throw new Error("backend down");
    }) as CallToolHandler);
    await expect(
      throwing(call("linear__get_issue", { id: "OPS-2" }), context),
    ).rejects.toThrow("backend down");

    expect(lines().map((l) => parse(l).outcome)).toEqual(["error", "error"]);
  });

  it("reports refused when a gateway middleware marked the result", async () => {
    const mw = createAccessLogCallToolMiddleware(true)((async () =>
      markRefused({
        content: [{ type: "text", text: "Refused: ..." }],
        isError: true,
      })) as CallToolHandler);
    await mw(call("linear__save_issue", { id: "OPS-717" }), context);
    expect(parse(lines()[0]).outcome).toBe("refused");
  });

  it("writes nothing when MCP_AUDIT_LOG turns it off", async () => {
    const handler = vi.fn(async () => ({ content: [] }));
    const mw = createAccessLogCallToolMiddleware(false)(
      handler as unknown as CallToolHandler,
    );
    await mw(call("linear__get_issue"), context);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(loggerMock.info).not.toHaveBeenCalled();
  });

  it("logs dashes for an unauthenticated caller and an unprefixed tool", async () => {
    const mw = createAccessLogCallToolMiddleware(true)((async () => ({
      content: [],
    })) as CallToolHandler);
    await mw(call("bare_tool"), { namespaceUuid: "ns", sessionId: "s" });
    const f = parse(lines()[0]);
    expect(f).toMatchObject({
      key: "-",
      role: "-",
      endpoint: "-",
      server: "unknown",
      tool: "bare_tool",
      target: "-",
    });
  });
});

describe("access log helpers", () => {
  it("is on by default and off only for off, false, 0 or no", () => {
    expect(accessLogEnabledFromEnv({})).toBe(true);
    expect(accessLogEnabledFromEnv({ MCP_AUDIT_LOG: "on" })).toBe(true);
    expect(accessLogEnabledFromEnv({ MCP_AUDIT_LOG: "1" })).toBe(true);
    for (const v of ["off", "false", "0", "no", " OFF "]) {
      expect(accessLogEnabledFromEnv({ MCP_AUDIT_LOG: v })).toBe(false);
    }
  });

  it("takes only identifier-shaped targets from id-like arguments", () => {
    expect(targetFromArgs({ id: "OPS-717" })).toBe("OPS-717");
    expect(targetFromArgs({ issueId: "uuid-1" })).toBe("uuid-1");
    expect(targetFromArgs({ issueIds: ["OPS-1", "OPS-2"] })).toBe(
      "OPS-1,OPS-2",
    );
    expect(
      targetFromArgs({ issueIds: ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"] }),
    ).toBe("A-1,A-2,A-3,A-4,A-5,+1");
    expect(targetFromArgs({ id: 42 })).toBe("42");
    // Free text in an id field, or no id at all, gives no target.
    expect(targetFromArgs({ id: "drop table; select *" })).toBeNull();
    expect(targetFromArgs({ query: "OPS-717" })).toBeNull();
    expect(targetFromArgs(undefined)).toBeNull();
  });

  it("quotes values with spaces or quotes so the line stays one logfmt record", () => {
    const line = formatAccessLine({
      ts: "2026-12-04T00:00:00.000Z",
      key: 'odd "name"\nx',
      server: "linear",
      tool: "get_issue",
      target: null,
      outcome: "ok",
      durationMs: 3,
    });
    expect(line).not.toContain("\n");
    expect(parse(line).key).toBe('odd "name"\nx');
  });
});
