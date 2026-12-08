// Run with: node --test local/macos/linear-mcp-serve.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.LINEAR_MCP_SERVE_IMPORT_ONLY = "1";
const {
  advertisedLine,
  advertisedSchema,
  createTokenSource,
  installTokenRenewal,
  mintToken,
  readClientCredentials,
  tokenCache,
} = await import("./linear-mcp-serve.mjs");

const DAY = 24 * 60 * 60 * 1000;
const SECRET = "s3cret-value-never-printed";

test("no client variables means no role identity", () => {
  assert.equal(readClientCredentials({}), null);
  assert.equal(readClientCredentials({ LINEAR_API_KEY: "lin_api_x" }), null);
  assert.equal(
    readClientCredentials({ LINEAR_CLIENT_ID: "", LINEAR_CLIENT_SECRET: " " }),
    null,
  );
});

test("both client variables give credentials with the default scope", () => {
  assert.deepEqual(
    readClientCredentials({
      LINEAR_CLIENT_ID: "id",
      LINEAR_CLIENT_SECRET: SECRET,
      LINEAR_OAUTH_SCOPE: "${LINEAR_OAUTH_SCOPE}",
    }),
    { clientId: "id", clientSecret: SECRET, scope: "read,write" },
  );
  assert.equal(
    readClientCredentials({
      LINEAR_CLIENT_ID: "id",
      LINEAR_CLIENT_SECRET: SECRET,
      LINEAR_OAUTH_SCOPE: "read",
    }).scope,
    "read",
  );
});

test("a half-set or unsubstituted pair refuses to start, naming no value", () => {
  for (const env of [
    { LINEAR_CLIENT_ID: "id" },
    { LINEAR_CLIENT_SECRET: SECRET },
    {
      LINEAR_CLIENT_ID: "${LINEAR_OPS_WORKER_CLIENT_ID}",
      LINEAR_CLIENT_SECRET: "${LINEAR_OPS_WORKER_CLIENT_SECRET}",
    },
    { LINEAR_CLIENT_ID: "id", LINEAR_CLIENT_SECRET: "${X}" },
  ]) {
    assert.throws(
      () => readClientCredentials(env),
      (error) =>
        /role identity is incomplete/.test(error.message) &&
        !error.message.includes(SECRET) &&
        !error.message.includes("${"),
    );
  }
});

function fakeFetch(status, body) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (body === undefined) throw new Error("no json");
        return body;
      },
    };
  };
  return { impl, calls };
}

const creds = { clientId: "id", clientSecret: SECRET, scope: "read,write" };

test("mintToken posts the client-credentials form and returns the expiry", async () => {
  const { impl, calls } = fakeFetch(200, {
    access_token: "tok-1",
    expires_in: 30 * 24 * 3600,
  });
  const token = await mintToken(creds, { fetchImpl: impl, now: () => 1000 });
  assert.deepEqual(token, {
    accessToken: "tok-1",
    issuedAt: 1000,
    expiresAt: 1000 + 30 * DAY,
  });
  assert.equal(calls[0].url, "https://api.linear.app/oauth/token");
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get("grant_type"), "client_credentials");
  assert.equal(form.get("client_id"), "id");
  assert.equal(form.get("client_secret"), SECRET);
  assert.equal(form.get("scope"), "read,write");
});

test("mintToken errors carry the status and error code, never a credential", async () => {
  const refused = fakeFetch(401, {
    error: "invalid_client",
    error_description: `bad ${SECRET}`,
  });
  await assert.rejects(mintToken(creds, { fetchImpl: refused.impl }), (e) => {
    assert.equal(e.message, "token request refused: HTTP 401, invalid_client");
    return true;
  });
  const empty = fakeFetch(200, { token_type: "Bearer" });
  await assert.rejects(
    mintToken(creds, { fetchImpl: empty.impl }),
    /no access_token/,
  );
  const down = async () => {
    throw new Error("fetch failed");
  };
  await assert.rejects(
    mintToken(creds, { fetchImpl: down }),
    /token request failed: fetch failed/,
  );
});

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function minter(c, outcomes) {
  let n = 0;
  const mint = async () => {
    const outcome = outcomes[Math.min(n, outcomes.length - 1)];
    n += 1;
    if (outcome instanceof Error) throw outcome;
    return { accessToken: outcome, issuedAt: c.now(), expiresAt: c.now() + 30 * DAY };
  };
  return { mint, count: () => n };
}

test("the token is reused until two thirds of its life, then re-minted", async () => {
  const c = clock();
  const m = minter(c, ["tok-1", "tok-2"]);
  const source = createTokenSource({ mint: m.mint, now: c.now, log: () => {} });
  assert.equal(await source.current(), "tok-1");
  c.advance(19 * DAY);
  assert.equal(await source.current(), "tok-1");
  assert.equal(m.count(), 1);
  c.advance(1 * DAY + 1);
  assert.equal(await source.current(), "tok-2");
  assert.equal(m.count(), 2);
});

test("a failed renewal keeps the valid token and retries after ten minutes", async () => {
  const c = clock();
  const logs = [];
  const m = minter(c, ["tok-1", new Error("token request refused: HTTP 503"), "tok-2"]);
  const source = createTokenSource({
    mint: m.mint,
    now: c.now,
    log: (l) => logs.push(l),
  });
  await source.current();
  c.advance(21 * DAY);
  assert.equal(await source.current(), "tok-1");
  assert.equal(await source.current(), "tok-1");
  assert.equal(m.count(), 2, "no retry inside the back-off");
  c.advance(10 * 60 * 1000);
  assert.equal(await source.current(), "tok-2");
  assert.match(logs[0], /HTTP 503/);
});

test("an expired token with no renewal fails the call", async () => {
  const c = clock();
  const m = minter(c, ["tok-1", new Error("token request refused: HTTP 401")]);
  const source = createTokenSource({ mint: m.mint, now: c.now, log: () => {} });
  await source.current();
  c.advance(30 * DAY);
  await assert.rejects(source.current(), /HTTP 401/);
});

test("concurrent callers share one mint", async () => {
  const c = clock();
  const m = minter(c, ["tok-1"]);
  const source = createTokenSource({ mint: m.mint, now: c.now, log: () => {} });
  const all = await Promise.all([1, 2, 3].map(() => source.current()));
  assert.deepEqual(all, ["tok-1", "tok-1", "tok-1"]);
  assert.equal(m.count(), 1);
});

test("a fresh token in the shared cache is used instead of minting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-token-test-"));
  try {
    const env = { LINEAR_TOKEN_CACHE_DIR: dir };
    const c = clock(5 * DAY);
    const first = createTokenSource({
      mint: minter(c, ["tok-1"]).mint,
      cache: tokenCache(creds, env),
      now: c.now,
      log: () => {},
    });
    assert.equal(await first.current(), "tok-1");
    const file = join(dir, "linear-mcp-tokens");
    assert.equal(statSync(file).mode & 0o777, 0o700);

    const second = minter(c, ["tok-other"]);
    const other = createTokenSource({
      mint: second.mint,
      cache: tokenCache(creds, env),
      now: c.now,
      log: () => {},
    });
    c.advance(DAY);
    assert.equal(await other.current(), "tok-1");
    assert.equal(second.count(), 0);
    assert.equal(tokenCache(creds, { LINEAR_TOKEN_CACHE: "off" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installTokenRenewal swaps the package client to the new token", async () => {
  class FakeAuth {
    constructor() {
      this.config = { type: "api", apiKey: "tok-1" };
      this.tokenData = { apiKey: "tok-1" };
      this.swaps = 0;
    }
    setActiveToken(t) {
      this.tokenData = t;
      this.swaps += 1;
    }
    async ensureAuthenticatedClient() {
      return `client:${this.tokenData.apiKey}`;
    }
  }
  let current = "tok-1";
  installTokenRenewal(FakeAuth, { current: async () => current });
  const auth = new FakeAuth();
  assert.equal(await auth.ensureAuthenticatedClient(), "client:tok-1");
  assert.equal(auth.swaps, 0);
  current = "tok-2";
  assert.equal(await auth.ensureAuthenticatedClient(), "client:tok-2");
  assert.equal(auth.config.apiKey, "tok-2");
  assert.equal(auth.swaps, 1);

  const oauth = new FakeAuth();
  oauth.config = { type: "oauth" };
  assert.equal(await oauth.ensureAuthenticatedClient(), "client:tok-1");
  assert.equal(oauth.swaps, 0);
});

test("advertised schemas drop not clauses and false property schemas, keep the rest", () => {
  const schema = {
    type: "object",
    properties: {
      body: { type: "string" },
      issueId: { type: "string" },
      gone: false,
      nested: { type: "object", properties: { a: { type: "string" } }, not: { required: ["a"] } },
    },
    required: ["body"],
    additionalProperties: false,
    not: { properties: { issueId: false, parentId: false } },
  };
  assert.deepEqual(advertisedSchema(schema), {
    type: "object",
    properties: {
      body: { type: "string" },
      issueId: { type: "string" },
      nested: { type: "object", properties: { a: { type: "string" } } },
    },
    required: ["body"],
    additionalProperties: false,
  });
  assert.equal(schema.not.properties.issueId, false, "the input is not modified");
});

test("only tools/list replies are rewritten on the wire", () => {
  const list = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: { tools: [{ name: "linear_create_comment", inputSchema: { type: "object", not: { required: ["x"] } } }] },
  }) + "\n";
  const out = advertisedLine(list);
  assert.ok(out.endsWith("\n"));
  assert.deepEqual(JSON.parse(out).result.tools[0].inputSchema, { type: "object" });
  const call = JSON.stringify({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: '{"tools": 1, "not": 2}' }] } }) + "\n";
  assert.equal(advertisedLine(call), call);
  assert.equal(advertisedLine("not json with \"tools\"\n"), "not json with \"tools\"\n");
});
