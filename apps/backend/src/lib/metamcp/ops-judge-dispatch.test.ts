import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getSession, select, findServer } = vi.hoisted(() => ({
  getSession: vi.fn(),
  select: vi.fn(),
  findServer: vi.fn(),
}));

vi.mock("@/utils/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../db/index", () => ({ db: { select } }));
vi.mock("../../db/repositories/mcp-servers.repo", () => ({
  mcpServersRepository: { findUuidByNameInNamespace: findServer },
}));
vi.mock("../../db/repositories/namespaces.repo", () => ({
  namespacesRepository: { findServersForNamespaceToolName: async () => [] },
}));
vi.mock("../../db/repositories/oauth-sessions.repo", () => ({
  oauthSessionsRepository: {},
}));
vi.mock("../../trpc/tools.impl", () => ({ toolsImplementations: { sync: async () => {} } }));
vi.mock("../config.service", () => ({
  configService: {
    getMcpResetTimeoutOnProgress: async () => false,
    getMcpTimeout: async () => 5000,
    getMcpMaxTotalTimeout: async () => 5000,
  },
}));
vi.mock("./fetch-metamcp", () => ({
  getMcpServers: async () => ({
    linear: { name: "linear" },
    "qbo-bv": { name: "qbo-bv" },
    "qbo-bl": { name: "qbo-bl" },
    other: { name: "other" },
  }),
}));
vi.mock("./mcp-server-pool", () => ({
  mcpServerPool: { getSession, getPoolStatus: () => ({ idle: 1, active: 0 }) },
}));
vi.mock("./cold-connect-broker-fallback", () => ({ resolveColdConnectBrokerFallback: () => undefined }));
vi.mock("./tools-sync-cache", () => ({ toolsSyncCache: { hasChanged: () => false } }));
vi.mock("./metamcp-middleware/auditing.functional", () => ({ createAuditingMiddleware: () => (next: unknown) => next }));

vi.mock("@/middleware/lookup-endpoint-middleware", () => ({
  lookupEndpoint: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    Object.assign(req, { endpointName: req.params.endpoint_name });
    next();
  },
}));
vi.mock("@/middleware/api-key-oauth.middleware", () => ({
  authenticateApiKey: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));

import metaRouter from "../../routers/public-metamcp/meta";
import { createMiddlewareEnabledHandlers } from "../../routers/public-metamcp/openapi/handlers";
import { clearFilterCache } from "./metamcp-middleware/filter-tools.functional";
import { clearOverrideCache } from "./metamcp-middleware/tool-overrides.functional";
import { createServer } from "./metamcp-proxy";

const judge = "12345678-1234-4567-89ab-123456789abc";
const other = "abcd5678-1234-4567-89ab-123456789abc";
const catalog: Record<string, string[]> = {
  linear: ["get_issue"],
  "qbo-bv": ["query", "report", "future_tool"],
  "qbo-bl": ["query"],
  other: ["sample"],
};
const upstream = vi.fn(async (server: string, request: { method: string; params?: { name?: string } }) => {
  if (request.method === "tools/list") {
    return { tools: catalog[server].map((name) => ({ name, inputSchema: { type: "object" } })) };
  }
  return { content: [{ type: "text", text: `${server}:${request.params?.name}` }] };
});
const clients: Client[] = [];
const callRequest = (name: string) => ({ method: "tools/call" as const, params: { name } });

async function mcp(namespaceUuid: string) {
  const { server } = await createServer(namespaceUuid, `test-${namespaceUuid}`);
  const [consumer, gateway] = InMemoryTransport.createLinkedPair();
  await server.connect(gateway);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(consumer);
  clients.push(client);
  return { list: () => client.listTools(), call: (name: string) => client.callTool({ name }) };
}

async function openapi(namespaceUuid: string) {
  const { handlerContext, listToolsWithMiddleware, callToolWithMiddleware } =
    createMiddlewareEnabledHandlers(`test-${namespaceUuid}`, namespaceUuid);
  return {
    list: () => listToolsWithMiddleware({ method: "tools/list" }, handlerContext),
    call: (name: string) => callToolWithMiddleware(callRequest(name), handlerContext),
  };
}

beforeEach(() => {
  vi.stubEnv("OPS_JUDGE_READ_ONLY_NAMESPACE", judge);
  clearOverrideCache();
  clearFilterCache();
  vi.clearAllMocks();
  getSession.mockImplementation(async (_sessionId, server: string) => ({
    client: {
      getServerCapabilities: () => ({ tools: {} }),
      getServerVersion: () => ({ name: server, version: "1" }),
      request: (request: { method: string }) => upstream(server, request),
    },
    listChangedSubscribers: new Set(),
  }));
  findServer.mockResolvedValue("fixture-server");
  select.mockImplementation((fields: Record<string, unknown>) => {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: async () =>
        "originalName" in fields ? [{ serverName: "qbo-bv", originalName: "report" }]
        : "overrideName" in fields ? [{ overrideName: "alias" }]
        : [],
    };
    return chain;
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

it("keeps the meta adapter working through an endpoint alias for the Judge namespace", async () => {
  const endpoint = "judge-fixture-alias";
  const gateway = await mcp(judge);
  const app = express();
  app.use("/metamcp", metaRouter);
  const listener = app.listen(0, "127.0.0.1");
  const realFetch = globalThis.fetch;
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("listening", resolve).once("error", reject);
    });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No test listener");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe(`/metamcp/${endpoint}/mcp`);
      const { method, params } = JSON.parse(String(init.body));
      if (method === "initialize") {
        return Response.json({}, { headers: { "mcp-session-id": "fixture-upstream" } });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ result: method === "tools/list" ? await gateway.list() : await gateway.call(params.name) });
    }));
    const rpc = (method: string, params: object, sessionId?: string) =>
      realFetch(`http://127.0.0.1:${address.port}/metamcp/${endpoint}/meta/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sessionId && { "mcp-session-id": sessionId }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    const init = await rpc("initialize", {});
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toBeTruthy();
    await init.json();
    const list = await rpc("tools/list", {}, session);
    expect((await list.json()).result.tools.map(({ name }: { name: string }) => name)).toContain("call_tool");
    const meta = async (name: string, args: object) =>
      (await rpc("tools/call", { name, arguments: args }, session)).json();
    const search = await meta("search_tools", {});
    expect(search.result.content[0].text).toMatch(/^2 of 2 tools:/);
    expect(search.result.content[0].text).toContain("qbo-bv__query");
    await expect(meta("call_tool", { name: "qbo-bv__query" })).resolves.toMatchObject({ result: { content: [{ text: "qbo-bv:query" }] } });
    upstream.mockClear();
    await expect(meta("call_tool", { name: "qbo-bv__report" })).resolves.toMatchObject({ result: { isError: true } });
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    const closed = new Promise<void>((resolve) => listener.close(() => resolve()));
    listener.closeAllConnections();
    await closed;
  }
});

describe.each([["MCP", mcp], ["OpenAPI", openapi]] as const)("Ops Judge %s dispatch", (_transport, connect) => {
  it("rejects disallowed direct calls before mappings or upstream lookups", async () => {
    const { call } = await connect(judge);
    select.mockClear();
    getSession.mockClear();
    for (const name of ["qbo-bv__report", "qbo-bv__future_tool", "qbo-bl__query", "qbo-bv__alias", "other__sample", "linear__"]) {
      expect(await call(name)).toMatchObject({ isError: true });
    }
    expect(select).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("calls the raw query even with a reverse mapping, and keeps Linear's existing aliases", async () => {
    const { list, call } = await connect(judge);
    expect(await call("qbo-bv__query")).toMatchObject({ content: [{ text: "qbo-bv:query" }] });
    expect((await list()).tools.map(({ name }) => name).sort()).toEqual([
      "linear__alias", "qbo-bv__query",
    ]);
    expect(await call("linear__alias")).toMatchObject({ content: [{ text: "linear:get_issue" }] });
    expect(await call("qbo-bv__query")).toMatchObject({ content: [{ text: "qbo-bv:query" }] });
  });

  it("does not forward a missing Linear tool", async () => {
    select.mockImplementation(() => { throw new Error("fixture mapping unavailable"); });
    const { call } = await connect(judge);
    await expect(call("linear__missing")).rejects.toThrow(/Unknown tool/);
    expect(upstream.mock.calls.every(([, request]) => request.method === "tools/list")).toBe(true);
  });

  it.each([other, undefined])("keeps existing list and call behavior with target %s", async (target) => {
    vi.stubEnv("OPS_JUDGE_READ_ONLY_NAMESPACE", target === other ? judge : undefined);
    select.mockImplementation(() => { throw new Error("fixture mapping unavailable"); });
    const { list, call } = await connect(target ?? judge);
    expect((await list()).tools.map(({ name }) => name).sort()).toEqual([
      "linear__get_issue", "other__sample", "qbo-bl__query", "qbo-bv__future_tool", "qbo-bv__query", "qbo-bv__report",
    ]);
    expect(await call("qbo-bv__report")).toMatchObject({ content: [{ text: "qbo-bv:report" }] });
  });
});
