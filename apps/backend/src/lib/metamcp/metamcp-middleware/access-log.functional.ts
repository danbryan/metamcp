/**
 * Access log: one logfmt line per proxied tools/call, written at info so it
 * reaches the pod log at LOG_LEVEL=info (warn does not) and Loki can parse it
 * with `| logfmt`:
 *
 *   event=mcp_audit ts=2026-12-04T22:30:21.123Z key=ops-worker role=worker
 *   method=api_key endpoint=ops-worker namespace=<uuid> server=linear
 *   tool=update_issue target=OPS-717 outcome=refused duration_ms=231
 *
 * (one line in the log; wrapped here.) It records who called what, never the
 * argument bodies: `target` is only a short identifier-shaped value taken
 * from id-like arguments, so free text and secrets cannot reach the log.
 *
 * outcome is `ok`, `error` (isError result or a thrown error) or `refused`
 * (a gateway middleware denied the call and marked its result with
 * markRefused). MCP_AUDIT_LOG=off|false|0|no turns the line off; default on.
 */
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import logger from "@/utils/logger";

import { parseToolName } from "../tool-name-parser";
import { CallToolMiddleware } from "./functional-middleware";

const refusedResults = new WeakSet<object>();

/** Tag a result as a gateway refusal so the access log reports `refused`. */
export function markRefused<T extends CallToolResult>(result: T): T {
  refusedResults.add(result);
  return result;
}

export function isRefused(result: unknown): boolean {
  return (
    typeof result === "object" && result !== null && refusedResults.has(result)
  );
}

export function accessLogEnabledFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.MCP_AUDIT_LOG ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(raw);
}

// Argument names that carry the object a call acts on, in preference order.
const TARGET_KEYS = ["id", "issueId", "identifier", "issueIds"];
// Identifier-shaped values only: a Linear key, a UUID, a numeric id.
const TARGET_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TARGETS = 5;

/** The call's target identifier(s) from its arguments, or null. */
export function targetFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const value = record[key];
    const values = Array.isArray(value) ? value : [value];
    const ids = values
      .filter(
        (v): v is string | number =>
          typeof v === "string" || typeof v === "number",
      )
      .map(String)
      .filter((v) => TARGET_VALUE.test(v));
    if (!ids.length) continue;
    const shown = ids.slice(0, MAX_TARGETS).join(",");
    return ids.length > MAX_TARGETS
      ? `${shown},+${ids.length - MAX_TARGETS}`
      : shown;
  }
  return null;
}

/** One logfmt pair; values with spaces, quotes or `=` are quoted and escaped. */
function pair(key: string, value: string | number | null | undefined) {
  if (value === null || value === undefined || value === "") {
    return `${key}=-`;
  }
  const text = String(value);
  return /^[^\s"=\\]+$/.test(text)
    ? `${key}=${text}`
    : `${key}=${JSON.stringify(text)}`;
}

export interface AccessLogEntry {
  ts: string;
  key?: string;
  role?: string;
  method?: string;
  endpoint?: string;
  namespace?: string;
  server: string;
  tool: string;
  target: string | null;
  outcome: "ok" | "error" | "refused";
  durationMs: number;
}

export function formatAccessLine(entry: AccessLogEntry): string {
  return [
    "event=mcp_audit",
    pair("ts", entry.ts),
    pair("key", entry.key),
    pair("role", entry.role),
    pair("method", entry.method),
    pair("endpoint", entry.endpoint),
    pair("namespace", entry.namespace),
    pair("server", entry.server),
    pair("tool", entry.tool),
    pair("target", entry.target),
    pair("outcome", entry.outcome),
    pair("duration_ms", entry.durationMs),
  ].join(" ");
}

export function createAccessLogCallToolMiddleware(
  enabled: boolean = accessLogEnabledFromEnv(),
): CallToolMiddleware {
  return (handler) => {
    if (!enabled) return handler;
    return async (request, context) => {
      const startedAt = new Date();
      const start = performance.now();
      const parsed = parseToolName(request.params.name);
      const write = (outcome: AccessLogEntry["outcome"]) => {
        try {
          logger.info(
            formatAccessLine({
              ts: startedAt.toISOString(),
              key: context.clientName,
              role: context.clientRole,
              method: context.clientMethod,
              endpoint: context.endpointName,
              namespace: context.namespaceUuid,
              server: parsed?.serverName ?? "unknown",
              tool: parsed?.originalToolName ?? request.params.name,
              target: targetFromArgs(request.params.arguments),
              outcome,
              durationMs: Math.round(performance.now() - start),
            }),
          );
        } catch {
          // The access line must never fail the call it describes.
        }
      };
      try {
        const result = await handler(request, context);
        write(isRefused(result) ? "refused" : result?.isError ? "error" : "ok");
        return result;
      } catch (error) {
        write("error");
        throw error;
      }
    };
  };
}
