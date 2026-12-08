import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Role identity: a server row that sets LINEAR_CLIENT_ID and
// LINEAR_CLIENT_SECRET acts as that Linear OAuth app's own user. The launcher
// mints a client-credentials token and hands it to the package as
// LINEAR_API_KEY. Without either variable nothing here runs and the package
// reads LINEAR_API_KEY exactly as before.
const TOKEN_URL = "https://api.linear.app/oauth/token";
const DEFAULT_SCOPE = "read,write";
// Tokens last about 30 days and cannot be refreshed, only minted again.
// Renew after two thirds of the lifetime (20 days), retry a failed renewal
// every 10 minutes, and stop using a token 5 minutes before it expires.
const RENEW_FRACTION = 2 / 3;
const RETRY_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const isUnsubstituted = (value) => /^\$\{[^}]*\}$/.test(value.trim());
const usable = (value) =>
  typeof value === "string" && value.trim() !== "" && !isUnsubstituted(value);

/**
 * The client credentials to mint with, or null when the row does not ask for
 * a role identity. Throws when it asks but a value is missing or was never
 * substituted (the gateway leaves `${VAR}` as is when the variable is unset),
 * so a role server never starts as nobody or as someone else.
 */
export function readClientCredentials(env) {
  const id = env.LINEAR_CLIENT_ID;
  const secret = env.LINEAR_CLIENT_SECRET;
  const present = (v) => typeof v === "string" && v.trim() !== "";
  if (!present(id) && !present(secret)) return null;
  const missing = [
    ["LINEAR_CLIENT_ID", id],
    ["LINEAR_CLIENT_SECRET", secret],
  ]
    .filter(([, v]) => !usable(v))
    .map(([name, v]) =>
      present(v) ? `${name} (unsubstituted placeholder)` : name,
    );
  if (missing.length) {
    throw new Error(`role identity is incomplete: ${missing.join(", ")}`);
  }
  return {
    clientId: id.trim(),
    clientSecret: secret.trim(),
    scope: usable(env.LINEAR_OAUTH_SCOPE)
      ? env.LINEAR_OAUTH_SCOPE.trim()
      : DEFAULT_SCOPE,
  };
}

/**
 * Mint a client-credentials access token. Errors name the HTTP status and
 * Linear's error code only, never the request or a credential.
 */
export async function mintToken(
  credentials,
  { fetchImpl = fetch, now = Date.now, timeoutMs = 15000 } = {},
) {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    scope: credentials.scope,
  });
  let response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `token request failed: ${error?.name === "TimeoutError" ? "timed out" : (error?.message ?? "network error")}`,
    );
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const code = typeof data?.error === "string" ? `, ${data.error}` : "";
    throw new Error(`token request refused: HTTP ${response.status}${code}`);
  }
  if (
    typeof data?.access_token !== "string" ||
    !data.access_token ||
    typeof data.expires_in !== "number"
  ) {
    throw new Error("token response had no access_token or expires_in");
  }
  const issuedAt = now();
  return {
    accessToken: data.access_token,
    issuedAt,
    expiresAt: issuedAt + data.expires_in * 1000,
  };
}

/**
 * A token file shared by every process of one app, so spawning a server
 * reuses the current token instead of minting another 30-day one. Mode 0600
 * in the container's temp dir; set LINEAR_TOKEN_CACHE=off to disable.
 */
export function tokenCache(credentials, env = process.env) {
  if (env.LINEAR_TOKEN_CACHE === "off") return null;
  const id = createHash("sha256")
    .update(`${credentials.clientId}\n${credentials.scope}`)
    .digest("hex")
    .slice(0, 16);
  const dir = join(env.LINEAR_TOKEN_CACHE_DIR || tmpdir(), "linear-mcp-tokens");
  const file = join(dir, `${id}.json`);
  return {
    read() {
      try {
        const t = JSON.parse(readFileSync(file, "utf8"));
        return typeof t?.accessToken === "string" &&
          typeof t.issuedAt === "number" &&
          typeof t.expiresAt === "number"
          ? t
          : null;
      } catch {
        return null;
      }
    },
    write(token) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(token), { mode: 0o600 });
        renameSync(tmp, file);
      } catch (error) {
        console.error(
          `[linear-mcp-serve] could not cache the token: ${error?.code ?? error?.message}`,
        );
      }
    },
  };
}

const renewAt = (t) => t.issuedAt + (t.expiresAt - t.issuedAt) * RENEW_FRACTION;

/**
 * Hands out a live token, minting a new one once the current one is past its
 * renewal point. A failed renewal keeps the old token while it is still valid
 * and retries after RETRY_MS; only an expired token with no renewal throws.
 */
export function createTokenSource({
  mint,
  cache = null,
  now = Date.now,
  log = (line) => console.error(`[linear-mcp-serve] ${line}`),
}) {
  let token = null;
  let inflight = null;
  let retryAfter = 0;

  const fresh = (t) => t && now() < renewAt(t);
  const valid = (t) => t && now() < t.expiresAt - EXPIRY_MARGIN_MS;

  async function renew() {
    const cached = cache?.read();
    if (fresh(cached)) {
      token = cached;
      return;
    }
    try {
      token = await mint();
      cache?.write(token);
      retryAfter = 0;
    } catch (error) {
      retryAfter = now() + RETRY_MS;
      if (!valid(token) && valid(cached)) token = cached;
      log(`could not mint a Linear token: ${error.message}`);
      if (!valid(token)) throw error;
    }
  }

  return {
    async current() {
      if (fresh(token)) return token.accessToken;
      if (!inflight && (now() >= retryAfter || !valid(token))) {
        inflight = renew().finally(() => {
          inflight = null;
        });
      }
      if (inflight) {
        try {
          await inflight;
        } catch (error) {
          if (!valid(token)) throw error;
        }
      }
      if (!valid(token)) {
        throw new Error("the Linear token expired and could not be renewed");
      }
      return token.accessToken;
    },
  };
}

/**
 * Keep every LinearAuth on the newest token. The package builds its client
 * once from LINEAR_API_KEY and awaits ensureAuthenticatedClient before each
 * tool call, so swapping the client there renews the key without a restart.
 */
export function installTokenRenewal(LinearAuth, source) {
  const original = LinearAuth.prototype.ensureAuthenticatedClient;
  LinearAuth.prototype.ensureAuthenticatedClient =
    async function ensureRoleToken() {
      if (this.config?.type === "api") {
        const apiKey = await source.current();
        if (this.tokenData?.apiKey !== apiKey) {
          this.config = { ...this.config, apiKey };
          this.setActiveToken({
            apiKey,
            refreshToken: "",
            expiresAt: Number.MAX_SAFE_INTEGER,
          });
        }
      }
      return original.call(this);
    };
}

/**
 * A tool input schema as advertised in tools/list, without the clauses xAI's
 * API rejects: every `not` (linear-mcp uses it for "at least one of" and "not
 * both" rules, with property schemas of `false` inside) and any property
 * schema that is `false`. The server still validates each call against the
 * full schema, so the rules hold; a client only loses the hint.
 */
export function advertisedSchema(schema) {
  if (Array.isArray(schema)) return schema.map(advertisedSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "not") continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      out.properties = {};
      for (const [name, prop] of Object.entries(value)) {
        if (prop !== false) out.properties[name] = advertisedSchema(prop);
      }
      continue;
    }
    out[key] = advertisedSchema(value);
  }
  return out;
}

/**
 * One stdio line as the client should see it: a tools/list result has each
 * tool's inputSchema passed through advertisedSchema. Any other line, or one
 * that does not parse, is returned unchanged.
 */
export function advertisedLine(line) {
  if (typeof line !== "string" || !line.includes('"tools"')) return line;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  const tools = message?.result?.tools;
  if (!Array.isArray(tools)) return line;
  message.result.tools = tools.map((tool) =>
    tool && typeof tool === "object" && tool.inputSchema
      ? { ...tool, inputSchema: advertisedSchema(tool.inputSchema) }
      : tool,
  );
  return JSON.stringify(message) + (line.endsWith("\n") ? "\n" : "");
}

/** Rewrite tools/list replies on their way out of the stdio transport. */
export function installAdvertisedSchemas(stream = process.stdout) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    if (typeof chunk === "string") return write(advertisedLine(chunk), ...rest);
    if (Buffer.isBuffer(chunk) && chunk.includes('"tools"')) {
      const line = chunk.toString("utf8");
      const next = advertisedLine(line);
      return write(next === line ? chunk : next, ...rest);
    }
    return write(chunk, ...rest);
  };
}

async function main() {
  const packageBuild = new URL("./node_modules/@kkaminsk/linear-mcp/build/", import.meta.url);

  let credentials = null;
  try {
    credentials = readClientCredentials(process.env);
  } catch (error) {
    console.error(`[linear-mcp-serve] ${error.message}; not starting`);
    process.exit(1);
  }
  if (credentials) {
    const source = createTokenSource({
      mint: () => mintToken(credentials),
      cache: tokenCache(credentials),
    });
    try {
      process.env.LINEAR_API_KEY = await source.current();
    } catch (error) {
      console.error(`[linear-mcp-serve] could not mint a Linear token: ${error.message}; not starting`);
      process.exit(1);
    }
    delete process.env.LINEAR_ACCESS_TOKEN;
    delete process.env.LINEAR_CLIENT_ID;
    delete process.env.LINEAR_CLIENT_SECRET;
    const { LinearAuth } = await import(new URL("auth.js", packageBuild));
    installTokenRenewal(LinearAuth, source);
  }

  process.argv[1] = fileURLToPath(new URL("runner.mjs", packageBuild));

  const { BaseHandler } = await import(new URL("core/handlers/base.handler.js", packageBuild));
  const originalCreateResponse = BaseHandler.prototype.createResponse;
  BaseHandler.prototype.createResponse = function createResponseWithPortableText(text, structuredContent) {
    const portableText = structuredContent === undefined
      ? text
      : `${text}\n${JSON.stringify(structuredContent)}`;
    return originalCreateResponse.call(this, portableText, structuredContent);
  };

  // linear-mcp 1.0.0 reads `issue` off the raw GraphQL data, which nests it
  // under `issueCreate`, so every create answered with an empty issue and no
  // identifier. Hand the handler the payload it expects.
  const { LinearGraphQLClient } = await import(new URL("graphql/client.js", packageBuild));
  const originalCreateIssue = LinearGraphQLClient.prototype.createIssue;
  LinearGraphQLClient.prototype.createIssue = async function createIssueUnwrapped(input) {
    const data = await originalCreateIssue.call(this, input);
    return data?.issueCreate ?? data;
  };

  // xAI rejects `not` and `false` property schemas in tool parameters, so a
  // Grok session that loads create_comment failed its turn. Advertise the
  // schemas without them; validation of each call is unchanged.
  installAdvertisedSchemas();

  const { runCli } = await import(new URL("index.js", packageBuild));
  await runCli();
}

// The test imports this file for its functions; nothing else sets this.
if (process.env.LINEAR_MCP_SERVE_IMPORT_ONLY !== "1") await main();
