/**
 * API key to endpoint binding (agent identity).
 *
 * A key with `allowed_endpoints` set may call only those endpoints; any other
 * endpoint answers 403 with a message that names the restriction. A key whose
 * column is NULL, or a row read before the column existed (field absent), must
 * behave exactly as before: the binding adds no new refusal to it.
 *
 * Driven as real express middleware against fake req/res, the same harness
 * shape as `api-key-identity-stamp.test.ts`.
 */

import { DatabaseEndpoint } from "@repo/zod-types";
import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { validateApiKeyMock, getAccessTokenMock, loggerMock } = vi.hoisted(
  () => ({
    validateApiKeyMock: vi.fn(),
    getAccessTokenMock: vi.fn(),
    loggerMock: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  }),
);

vi.mock("@/utils/logger", () => ({ default: loggerMock }));

vi.mock("../db/repositories/api-keys.repo", () => ({
  ApiKeysRepository: class {
    validateApiKey = validateApiKeyMock;
  },
}));

vi.mock("../db/repositories/oauth.repo", () => ({
  oauthRepository: { getAccessToken: getAccessTokenMock },
}));

const { authenticateApiKey, checkApiKeyAccess } = await import(
  "./api-key-oauth.middleware"
);

const KEY_UUID = "44444444-4444-4444-8444-444444444444";
const OWNER_ID = "user-owner";
const API_KEY = "sk_mt_livekey000000";

const makeEndpoint = (
  overrides: Partial<DatabaseEndpoint> = {},
): DatabaseEndpoint => ({
  uuid: "11111111-1111-4111-8111-111111111111",
  name: "ops-worker",
  description: null,
  namespace_uuid: "33333333-3333-4333-8333-333333333333",
  enable_api_key_auth: true,
  enable_max_rate: false,
  enable_client_max_rate: false,
  max_rate_seconds: null,
  max_rate: null,
  client_max_rate: null,
  client_max_rate_seconds: null,
  client_max_rate_strategy: null,
  client_max_rate_strategy_key: null,
  enable_oauth: false,
  use_query_param_auth: false,
  created_at: new Date("2026-07-01T00:00:00Z"),
  updated_at: new Date("2026-07-01T00:00:00Z"),
  user_id: null,
  ...overrides,
});

interface FakeRes {
  statusCode: number;
  body: Record<string, unknown> | undefined;
  status(code: number): FakeRes;
  json(payload: Record<string, unknown>): FakeRes;
  set(): FakeRes;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: undefined,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
    set() {
      return res;
    },
  };
  return res;
}

let ipCounter = 0;

async function authenticate(endpoint: DatabaseEndpoint) {
  ipCounter += 1;
  const req = {
    method: "POST",
    url: "/mcp",
    headers: { "x-api-key": API_KEY },
    query: {},
    protocol: "https",
    get: () => "mcp.example.com",
    ip: `10.2.0.${ipCounter}`,
    socket: { remoteAddress: `10.2.0.${ipCounter}` },
    endpoint,
    endpointName: endpoint.name,
    namespaceUuid: endpoint.namespace_uuid,
  } as unknown as express.Request;
  const res = makeRes();
  let served = false;
  await authenticateApiKey(req, res as unknown as express.Response, () => {
    served = true;
  });
  return {
    served,
    res,
    req: req as express.Request & {
      apiKeyName?: string;
      apiKeyRole?: string;
      apiKeyUuid?: string;
    },
  };
}

const keyRow = (over: Record<string, unknown> = {}) => ({
  valid: true,
  user_id: OWNER_ID,
  key_uuid: KEY_UUID,
  name: "ops worker",
  role: null,
  allowed_endpoints: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_URL", "https://mcp.example.com");
  validateApiKeyMock.mockResolvedValue(keyRow());
});

describe("API key endpoint binding", () => {
  it("lets an unrestricted key (NULL) call any endpoint, as before", async () => {
    for (const name of ["ops-worker", "full-access", "anything"]) {
      const { served, res } = await authenticate(makeEndpoint({ name }));
      expect(served).toBe(true);
      expect(res.statusCode).toBe(200);
    }
  });

  it("lets a key from a row without the column (pre-migration shape) through", async () => {
    validateApiKeyMock.mockResolvedValue({
      valid: true,
      user_id: OWNER_ID,
      key_uuid: KEY_UUID,
    });
    const { served } = await authenticate(
      makeEndpoint({ name: "full-access" }),
    );
    expect(served).toBe(true);
  });

  it("lets a restricted key call a listed endpoint", async () => {
    validateApiKeyMock.mockResolvedValue(
      keyRow({ allowed_endpoints: ["ops-worker", "ops-read"] }),
    );
    expect(
      (await authenticate(makeEndpoint({ name: "ops-worker" }))).served,
    ).toBe(true);
    expect(
      (await authenticate(makeEndpoint({ name: "ops-read" }))).served,
    ).toBe(true);
  });

  it("answers 403 with a clear message when a restricted key calls another endpoint", async () => {
    validateApiKeyMock.mockResolvedValue(
      keyRow({ allowed_endpoints: ["ops-worker"] }),
    );
    const { served, res } = await authenticate(
      makeEndpoint({ name: "full-access" }),
    );
    expect(served).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body?.error).toBe("Access denied");
    expect(String(res.body?.message)).toBe(
      'This API key is restricted to the endpoint(s) ops-worker and cannot call endpoint "full-access".',
    );
    // The refusal reaches the pod log at LOG_LEVEL=info, without the key.
    const logged = loggerMock.info.mock.calls.map((c) => String(c[0]));
    expect(logged.some((l) => l.includes("[endpoint-binding] refused"))).toBe(
      true,
    );
    expect(logged.join(" ")).not.toContain(API_KEY);
  });

  it("enforces the binding on the API key branch of a dual-auth endpoint too", async () => {
    validateApiKeyMock.mockResolvedValue(
      keyRow({ allowed_endpoints: ["ops-worker"] }),
    );
    const { served, res } = await authenticate(
      makeEndpoint({ name: "full-access", enable_oauth: true }),
    );
    expect(served).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  it("treats an empty list as no endpoint at all", () => {
    const r = checkApiKeyAccess(
      { user_id: OWNER_ID, allowed_endpoints: [] },
      makeEndpoint(),
    );
    expect(r.allowed).toBe(false);
  });

  it("keeps the owner checks for an allowed endpoint", () => {
    // Listed, but a public key on a private endpoint is still refused.
    const r = checkApiKeyAccess(
      { user_id: null, allowed_endpoints: ["ops-worker"] },
      makeEndpoint({ user_id: OWNER_ID }),
    );
    expect(r.allowed).toBe(false);
  });

  it("stamps the key name and role, falling back to the name for the role", async () => {
    const plain = await authenticate(makeEndpoint());
    expect(plain.req.apiKeyName).toBe("ops worker");
    expect(plain.req.apiKeyRole).toBe("ops worker");

    validateApiKeyMock.mockResolvedValue(keyRow({ role: "worker" }));
    const roled = await authenticate(makeEndpoint());
    expect(roled.req.apiKeyName).toBe("ops worker");
    expect(roled.req.apiKeyRole).toBe("worker");
  });
});
