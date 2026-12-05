import { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { getTableName, SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Two public servers share the name `linear`, one per namespace (Dan's own in
// Operations, the worker role's in Ops-Worker). These tests run the real
// middleware queries against a small in-memory database that evaluates the
// rendered drizzle SQL, so a lookup by name alone picks whichever `linear`
// row comes first and fails them.

type Row = Record<string, unknown>;
const data = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock("@/utils/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../db/index", async () => {
  const { PgDialect: Dialect } = await import("drizzle-orm/pg-core");
  const { getTableName: tableName } = await import("drizzle-orm");
  const dialect = new Dialect();
  const COLUMN = /"(\w+)"\."(\w+)"/g;

  // `"a"."x" = $1 and "b"."y" = "c"."z"` -> equality terms
  function terms(condition: SQL) {
    const { sql, params } = dialect.sqlToQuery(condition);
    const out: Array<{ left: string; right: string | { value: unknown } }> = [];
    for (const part of sql.replace(/[()]/g, "").split(/ and /)) {
      const [lhs, rhs] = part.split(" = ").map((s) => s.trim());
      const left = [...lhs.matchAll(COLUMN)].map((m) => `${m[1]}.${m[2]}`)[0];
      const param = rhs.match(/^\$(\d+)$/);
      out.push({
        left,
        right: param
          ? { value: params[Number(param[1]) - 1] }
          : [...rhs.matchAll(COLUMN)].map((m) => `${m[1]}.${m[2]}`)[0],
      });
    }
    return out;
  }

  const get = (row: Record<string, Row>, ref: string) => {
    const [table, column] = ref.split(".");
    return row[table]?.[column];
  };
  const matches = (row: Record<string, Row>, condition: SQL) =>
    terms(condition).every(({ left, right }) =>
      typeof right === "string"
        ? get(row, left) === get(row, right)
        : get(row, left) === right.value,
    );

  function select(fields: Record<string, { name: string; table: never }>) {
    let rows: Array<Record<string, Row>> = [];
    const chain = {
      from(table: never) {
        const name = tableName(table);
        rows = (data.tables[name] ?? []).map((r) => ({ [name]: r }));
        return chain;
      },
      innerJoin(table: never, on: SQL) {
        const name = tableName(table);
        rows = rows.flatMap((left) =>
          (data.tables[name] ?? [])
            .map((r) => ({ ...left, [name]: r }))
            .filter((joined) => matches(joined, on)),
        );
        return chain;
      },
      where(condition: SQL) {
        return Promise.resolve(
          rows
            .filter((row) => matches(row, condition))
            .map((row) =>
              Object.fromEntries(
                Object.entries(fields).map(([alias, column]) => [
                  alias,
                  row[tableName(column.table)]?.[column.name],
                ]),
              ),
            ),
        );
      },
    };
    return chain;
  }
  return { db: { select } };
});

import { mcpServersRepository } from "../../../db/repositories/mcp-servers.repo";
import {
  mcpServersTable,
  namespaceServerMappingsTable,
  namespaceToolMappingsTable,
  toolsTable,
} from "../../../db/schema";
import {
  clearFilterCache,
  createFilterCallToolMiddleware,
  createFilterListToolsMiddleware,
} from "./filter-tools.functional";
import {
  clearOverrideCache,
  createToolOverridesCallToolMiddleware,
  createToolOverridesListToolsMiddleware,
} from "./tool-overrides.functional";

const OPS = "ns-operations";
const WORKER = "ns-ops-worker";

const servers = {
  dan: { uuid: "srv-linear-dan", name: "linear" },
  worker: { uuid: "srv-linear-worker", name: "linear" },
  slack: { uuid: "srv-slack", name: "slack" },
};

function tool(uuid: string, server: string, name: string): Row {
  return { uuid, mcp_server_uuid: server, name };
}

function mapping(
  namespace: string,
  toolUuid: string,
  server: string,
  status: "ACTIVE" | "INACTIVE",
  override: { name?: string; description?: string } = {},
): Row {
  return {
    namespace_uuid: namespace,
    tool_uuid: toolUuid,
    mcp_server_uuid: server,
    status,
    override_name: override.name ?? null,
    override_title: null,
    override_description: override.description ?? null,
    override_annotations: null,
  };
}

function seed(serverOrder: Array<keyof typeof servers>) {
  data.tables = {
    [getTableName(mcpServersTable)]: serverOrder.map((k) => servers[k]),
    [getTableName(namespaceServerMappingsTable)]: [
      { namespace_uuid: OPS, mcp_server_uuid: servers.dan.uuid },
      { namespace_uuid: OPS, mcp_server_uuid: servers.slack.uuid },
      { namespace_uuid: WORKER, mcp_server_uuid: servers.worker.uuid },
      { namespace_uuid: WORKER, mcp_server_uuid: servers.slack.uuid },
    ],
    [getTableName(toolsTable)]: [
      tool("t-dan-get", servers.dan.uuid, "linear_get_issue"),
      tool("t-dan-delete", servers.dan.uuid, "linear_delete_issue"),
      tool("t-worker-get", servers.worker.uuid, "linear_get_issue"),
      tool("t-worker-delete", servers.worker.uuid, "linear_delete_issue"),
      tool("t-slack-post", servers.slack.uuid, "post_message"),
    ],
    [getTableName(namespaceToolMappingsTable)]: [
      // Operations: delete is off, get keeps Dan's description
      mapping(OPS, "t-dan-get", servers.dan.uuid, "ACTIVE", {
        name: "get_issue",
        description: "dan get",
      }),
      mapping(OPS, "t-dan-delete", servers.dan.uuid, "INACTIVE"),
      mapping(OPS, "t-slack-post", servers.slack.uuid, "INACTIVE"),
      // Ops-Worker: the opposite, so reading the other row shows
      mapping(WORKER, "t-worker-get", servers.worker.uuid, "INACTIVE", {
        name: "get_issue",
        description: "worker get",
      }),
      mapping(WORKER, "t-worker-delete", servers.worker.uuid, "ACTIVE", {
        name: "delete_issue",
        description: "worker delete",
      }),
      mapping(WORKER, "t-slack-post", servers.slack.uuid, "ACTIVE"),
    ],
  };
}

const ctx = (namespaceUuid: string) => ({ namespaceUuid, sessionId: "s" });
const upstream = (names: string[]): Tool[] =>
  names.map((name) => ({
    name,
    description: `${name} upstream`,
    inputSchema: { type: "object" as const },
  }));
const ALL = [
  "linear__linear_get_issue",
  "linear__linear_delete_issue",
  "slack__post_message",
];

async function listFiltered(namespaceUuid: string) {
  const list = createFilterListToolsMiddleware({ cacheEnabled: false })(
    async () => ({ tools: upstream(ALL) }),
  );
  const { tools } = await list(
    { method: "tools/list", params: {} },
    ctx(namespaceUuid),
  );
  return tools.map((t) => t.name).sort();
}

async function callFiltered(namespaceUuid: string, name: string) {
  const downstream = vi.fn(
    async (): Promise<CallToolResult> => ({ content: [] }),
  );
  const call = createFilterCallToolMiddleware({ cacheEnabled: false })(
    downstream,
  );
  const result = await call(
    { method: "tools/call", params: { name, arguments: {} } },
    ctx(namespaceUuid),
  );
  return { reached: downstream.mock.calls.length === 1, result };
}

for (const order of [
  ["dan", "worker", "slack"],
  ["worker", "dan", "slack"],
] as Array<Array<keyof typeof servers>>) {
  describe(`same-named servers in two namespaces (rows ${order.join(", ")})`, () => {
    beforeEach(() => {
      seed(order);
      clearFilterCache();
      clearOverrideCache();
    });

    it("resolves the name to each namespace's own row", async () => {
      await expect(
        mcpServersRepository.findUuidByNameInNamespace("linear", OPS),
      ).resolves.toBe(servers.dan.uuid);
      await expect(
        mcpServersRepository.findUuidByNameInNamespace("linear", WORKER),
      ).resolves.toBe(servers.worker.uuid);
      await expect(
        mcpServersRepository.findUuidByNameInNamespace("linear", "ns-other"),
      ).resolves.toBeNull();
    });

    it("filters tools/list by the status of its own server's tools", async () => {
      expect(await listFiltered(OPS)).toEqual(["linear__linear_get_issue"]);
      expect(await listFiltered(WORKER)).toEqual([
        "linear__linear_delete_issue",
        "slack__post_message",
      ]);
    });

    it("refuses a call by the status of its own server's tool", async () => {
      expect(
        (await callFiltered(OPS, "linear__linear_delete_issue")).reached,
      ).toBe(false);
      expect(
        (await callFiltered(OPS, "linear__linear_get_issue")).reached,
      ).toBe(true);
      expect(
        (await callFiltered(WORKER, "linear__linear_get_issue")).reached,
      ).toBe(false);
      expect(
        (await callFiltered(WORKER, "linear__linear_delete_issue")).reached,
      ).toBe(true);
    });

    it("applies each namespace's own overrides", async () => {
      // Caches on, as in production, to show the cache keeps them apart too
      const list = createToolOverridesListToolsMiddleware()(async () => ({
        tools: upstream(["linear__linear_get_issue"]),
      }));
      const ops = await list({ method: "tools/list", params: {} }, ctx(OPS));
      const worker = await list(
        { method: "tools/list", params: {} },
        ctx(WORKER),
      );
      expect(ops.tools.map((t) => [t.name, t.description])).toEqual([
        ["linear__get_issue", "dan get"],
      ]);
      expect(worker.tools.map((t) => [t.name, t.description])).toEqual([
        ["linear__get_issue", "worker get"],
      ]);
    });

    it("maps an override name back to the original in each namespace", async () => {
      const seen: string[] = [];
      const call = createToolOverridesCallToolMiddleware({
        cacheEnabled: false,
      })(async (request) => {
        seen.push(request.params.name);
        return { content: [] };
      });
      await call(
        { method: "tools/call", params: { name: "linear__delete_issue" } },
        ctx(WORKER),
      );
      // Operations has no delete_issue override, so the name passes through
      await call(
        { method: "tools/call", params: { name: "linear__delete_issue" } },
        ctx(OPS),
      );
      expect(seen).toEqual([
        "linear__linear_delete_issue",
        "linear__delete_issue",
      ]);
    });
  });
}

describe("single-named servers", () => {
  beforeEach(() => {
    seed(["dan", "slack"]);
    clearFilterCache();
    clearOverrideCache();
  });

  it("resolves the one row from every namespace that maps it", async () => {
    await expect(
      mcpServersRepository.findUuidByNameInNamespace("slack", OPS),
    ).resolves.toBe(servers.slack.uuid);
    await expect(
      mcpServersRepository.findUuidByNameInNamespace("slack", WORKER),
    ).resolves.toBe(servers.slack.uuid);
  });

  it("reads status per namespace exactly as before", async () => {
    expect((await callFiltered(OPS, "slack__post_message")).reached).toBe(
      false,
    );
    expect((await callFiltered(WORKER, "slack__post_message")).reached).toBe(
      true,
    );
  });

  it("lets through a tool whose server the namespace does not map", async () => {
    // The previous by-name lookup found the row, found no mapping in this
    // namespace and allowed it; the scoped lookup finds no server and also
    // allows it, so unmapped prefixes behave as before
    expect(
      (await callFiltered("ns-other", "slack__post_message")).reached,
    ).toBe(true);
  });
});
