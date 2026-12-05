/**
 * Done gate for templated Operations tickets (Linear AI-754).
 *
 * An agent finishing a recurring OPS ticket moves it to In Review; a change
 * to a completed-type state is refused unless the ticket carries a passing
 * judge verdict for its current description. The judge
 * (ops-judge/scripts/ops_verdict.py) records each verdict as a comment whose
 * last line is `ops-verdict:v1:<base64url payload>:<hmac hex>`. The HMAC key
 * is held only by the judge and the gateways, because every agent writes to
 * Linear as the same user and a bare comment marker would be forgeable.
 *
 * Modes (OPS_DONE_GATE_MODE): "report" (default) logs what would have been
 * refused and refuses nothing; "enforce" refuses, and also refuses when the
 * verdict cannot be read; "off" skips the gate.
 *
 * Judge identity (OPS_DONE_GATE_JUDGE_KEYS, comma-separated API key names or
 * key uuids): when set, only a call authenticated with one of those keys may
 * move a templated ticket to a completed state, and it still needs a passing
 * verdict. Any other caller is refused (enforce) or logged as would-refuse
 * (report) whatever its comments say. Unset keeps the verdict check alone.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  CallToolRequest,
  CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import logger from "@/utils/logger";

import { parseToolName } from "../tool-name-parser";
import { markRefused } from "./access-log.functional";
import {
  CallToolHandler,
  CallToolMiddleware,
  MetaMCPHandlerContext,
} from "./functional-middleware";

export type DoneGateMode = "off" | "report" | "enforce";

export interface DoneGateConfig {
  mode: DoneGateMode;
  key: string | null;
  teams: string[];
  titles: string[];
  // API key names or uuids allowed to set Done; null or absent means any caller.
  judgeKeys?: string[] | null;
}

// Title suffixes of the OPS ticket templates in the vault
// (Operations/Ticket-Templates). `ops_verdict.py titles` prints the current
// list for OPS_DONE_GATE_TITLES when a template is added or renamed.
export const DEFAULT_TEMPLATE_TITLES = [
  "Monthly Operations",
  "Monthly Payments & Payables",
  "Payroll",
  "Pull Bank Statements",
  "Coinbase Monthly Sync",
  "QBO Transaction Categorization",
  "Reconcile Bank Accounts",
  "Payment Verification",
  "Credit Card Expiration Check",
  "QBO Audit",
  "Contacts Sweep",
  "CCC Backup",
];

// Linear tool results are loosely shaped JSON read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LinearJson = any;

const VERDICT_LINE = /ops-verdict:v1:([A-Za-z0-9_-]+):([0-9a-f]{64})/g;
const STATE_TTL_MS = 10 * 60 * 1000;

export function doneGateConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DoneGateConfig {
  const raw = (env.OPS_DONE_GATE_MODE || "report").toLowerCase();
  const mode: DoneGateMode =
    raw === "off" || raw === "enforce" ? raw : "report";
  const list = (v: string | undefined, sep: string, dflt: string[]) =>
    v
      ? v
          .split(sep)
          .map((s) => s.trim())
          .filter(Boolean)
      : dflt;
  return {
    mode,
    key: env.OPS_VERDICT_HMAC_KEY || null,
    teams: list(env.OPS_DONE_GATE_TEAMS, ",", ["OPS"]),
    titles: list(env.OPS_DONE_GATE_TITLES, "|", DEFAULT_TEMPLATE_TITLES),
    judgeKeys: (() => {
      const keys = list(env.OPS_DONE_GATE_JUDGE_KEYS, ",", []);
      return keys.length ? keys : null;
    })(),
  };
}

/** Whether this call came from a judge key. Always true when no list is set. */
export function isJudgeCaller(
  context: Pick<
    MetaMCPHandlerContext,
    "clientMethod" | "clientName" | "clientId"
  >,
  config: Pick<DoneGateConfig, "judgeKeys">,
): boolean {
  if (!config.judgeKeys) return true;
  if (context.clientMethod !== "api_key") return false;
  return config.judgeKeys.some(
    (k) => k === context.clientName || k === context.clientId,
  );
}

/** The refusal for a non-judge caller when judge keys are configured. */
export function judgeOnlyRefusal(
  context: Pick<MetaMCPHandlerContext, "clientName" | "clientRole">,
): GateDecision {
  const who = context.clientName
    ? `key "${context.clientName}"${context.clientRole && context.clientRole !== context.clientName ? ` (role ${context.clientRole})` : ""}`
    : "an unidentified caller";
  return {
    action: "refuse",
    why: `only the judge may move it to a completed state, and this call came from ${who}`,
    failing: [],
  };
}

// Same normalisation as ops_verdict.desc_hash: CRLF to LF, outer blanks off.
export function descriptionHash(description: string | null | undefined) {
  const text = (description ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface Verdict {
  issue: string;
  ident: string;
  desc_sha256: string;
  verdict: string;
  judged_at: string;
  failing: Array<{ id: string | null; verdict: string; reasons: string[] }>;
}

export function signPayload(payloadB64: string, key: string) {
  return createHmac("sha256", key).update(payloadB64).digest("hex");
}

/** Every correctly signed verdict in the comment bodies. Forged or mangled lines are dropped. */
export function readVerdicts(bodies: string[], key: string): Verdict[] {
  const out: Verdict[] = [];
  for (const body of bodies) {
    for (const m of (body || "").matchAll(VERDICT_LINE)) {
      const want = Buffer.from(signPayload(m[1], key), "hex");
      const got = Buffer.from(m[2], "hex");
      if (want.length !== got.length || !timingSafeEqual(want, got)) continue;
      try {
        out.push(JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")));
      } catch {
        continue;
      }
    }
  }
  return out;
}

export interface GateIssue {
  id: string;
  identifier: string;
  teamKey: string;
  title: string;
  description: string;
}

export type GateDecision =
  | { action: "allow"; why: string }
  | { action: "refuse"; why: string; failing: Verdict["failing"] };

export function isTemplated(issue: GateIssue, config: DoneGateConfig) {
  if (!config.teams.includes(issue.teamKey)) return false;
  const m = /^\d{4}-\d\d: (.*)$/.exec(issue.title.trim());
  return !!m && config.titles.includes(m[1].trim());
}

/** The decision for one issue moving to a completed state. */
export function decideDone(
  issue: GateIssue,
  verdicts: Verdict[],
  config: DoneGateConfig,
): GateDecision {
  if (!isTemplated(issue, config)) {
    return { action: "allow", why: "not a templated OPS ticket" };
  }
  const mine = verdicts
    .filter((v) => v.issue === issue.id && v.ident === issue.identifier)
    .sort((a, b) => b.judged_at.localeCompare(a.judged_at));
  const hash = descriptionHash(issue.description);
  const current = mine.find((v) => v.desc_sha256 === hash);
  if (current?.verdict === "pass") {
    return { action: "allow", why: `passing verdict ${current.judged_at}` };
  }
  if (current) {
    return {
      action: "refuse",
      why: `the judge verdict of ${current.judged_at} is ${current.verdict.toUpperCase()}`,
      failing: current.failing || [],
    };
  }
  if (mine.length) {
    return {
      action: "refuse",
      why: `the description changed after the last verdict (${mine[0].judged_at}), so it no longer applies`,
      failing: [],
    };
  }
  return { action: "refuse", why: "no judge verdict yet", failing: [] };
}

export function refusalText(
  refusals: Array<{ issue: GateIssue; decision: GateDecision }>,
  inReview: { id: string; name: string } | null,
) {
  const target = inReview
    ? `${inReview.name} (stateId ${inReview.id})`
    : "In Review";
  const lines = [
    "Refused: a templated Operations ticket moves to Done only after the judge passes it.",
  ];
  for (const { issue, decision } of refusals) {
    lines.push(`${issue.identifier}: ${decision.why}.`);
    if (decision.action === "refuse" && decision.failing.length) {
      lines.push("Boxes the judge did not pass:");
      for (const f of decision.failing) {
        lines.push(
          `- ${f.id || "box"} (${f.verdict}): ${(f.reasons || []).join("; ")}`,
        );
      }
    }
  }
  lines.push(
    `What to do: fix anything listed above on the ticket, then move it to ${target} and stop. ` +
      "Do not set Done yourself; the judge grades In Review tickets and moves passing ones to Done.",
  );
  return lines.join("\n");
}

/** JSON out of a Linear tool result: structuredContent, else the JSON in its text. */
export function parseToolJson(result: CallToolResult): LinearJson {
  if (
    result.structuredContent &&
    typeof result.structuredContent === "object"
  ) {
    return result.structuredContent;
  }
  const text = (result.content || [])
    .map((c: LinearJson) => (c.type === "text" ? c.text : ""))
    .join("");
  for (const start of [0, text.lastIndexOf("\n{") + 1, text.indexOf("{")]) {
    if (start < 0) continue;
    try {
      return JSON.parse(text.slice(start));
    } catch {
      continue;
    }
  }
  throw new Error(`unparseable tool result: ${text.slice(0, 120)}`);
}

interface StateRow {
  id: string;
  name: string;
  type: string;
}

let stateCache: { at: number; rows: StateRow[] } | null = null;

export function clearDoneGateCache() {
  stateCache = null;
}

/** The tool being called, when it is a Linear issue update that can set a state. */
function stateChange(request: CallToolRequest) {
  const parsed = parseToolName(request.params.name);
  if (!parsed) return null;
  const tail = parsed.originalToolName;
  const prefix = tail.startsWith("linear_") ? "linear_" : "";
  const base = tail.slice(prefix.length);
  const args = (request.params.arguments || {}) as LinearJson;
  let ids: string[] = [];
  let fields: LinearJson = {};
  if (base === "bulk_update_issues") {
    ids = Array.isArray(args.issueIds) ? args.issueIds.map(String) : [];
    fields = args.update || {};
  } else if (base === "update_issue" || base === "save_issue") {
    ids = args.id ? [String(args.id)] : [];
    fields = args;
  } else {
    return null;
  }
  const stateId = fields.stateId ?? null;
  const stateName = typeof fields.state === "string" ? fields.state : null;
  if (!ids.length || (!stateId && !stateName)) return null;
  return {
    tool: (name: string) => `${parsed.serverName}__${prefix}${name}`,
    ids,
    stateId: stateId ? String(stateId) : null,
    stateName,
    newDescription:
      typeof fields.description === "string" ? fields.description : null,
  };
}

export function createDoneGateCallToolMiddleware(
  config: DoneGateConfig = doneGateConfigFromEnv(),
): CallToolMiddleware {
  return (handler: CallToolHandler) => {
    return async (request, context: MetaMCPHandlerContext) => {
      if (config.mode === "off") return handler(request, context);
      const change = stateChange(request);
      if (!change) return handler(request, context);

      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await handler(
          {
            method: "tools/call",
            params: { name: change.tool(name), arguments: args },
          } as CallToolRequest,
          context,
        );
        if (r.isError) {
          throw new Error(
            `${name}: ${JSON.stringify(r.content).slice(0, 200)}`,
          );
        }
        return parseToolJson(r);
      };

      const states = async (): Promise<StateRow[]> => {
        if (stateCache && Date.now() - stateCache.at < STATE_TTL_MS) {
          return stateCache.rows;
        }
        const rows: StateRow[] = [];
        let after: string | undefined;
        for (let page = 0; page < 5; page++) {
          const r = await call("list_workflow_states", {
            first: 250,
            ...(after ? { after } : {}),
          });
          rows.push(...(r.states || []));
          if (!r.pageInfo?.hasNextPage) break;
          after = r.pageInfo.endCursor;
        }
        stateCache = { at: Date.now(), rows };
        return rows;
      };

      const label = `[done-gate ${config.mode}] ${request.params.name} ${change.ids.join(",")} by ${context.clientName ?? "unknown"}`;
      const refusals: Array<{ issue: GateIssue; decision: GateDecision }> = [];
      let inReview: StateRow | null = null;
      const judge = isJudgeCaller(context, config);
      const findInReview = async (teamId: string | undefined) => {
        if (inReview || !teamId) return;
        // Team-scoped, so the agent gets the In Review id of its own team.
        const team = await call("list_workflow_states", {
          teamId,
          first: 100,
        }).catch(() => null);
        inReview =
          (team?.states || []).find((s: StateRow) => s.name === "In Review") ||
          null;
      };
      try {
        const want = (change.stateId ?? change.stateName ?? "").toLowerCase();
        const match = (s: StateRow) =>
          s.id === want || s.name.toLowerCase() === want;
        let target = (await states()).find(match);
        if (!target) {
          clearDoneGateCache();
          target = (await states()).find(match);
        }
        if (!target) throw new Error(`unknown target state ${want}`);
        if (target.type !== "completed") return handler(request, context);

        for (const id of change.ids) {
          const raw = (await call("get_issue", { id })).issue;
          const issue: GateIssue = {
            id: raw.id,
            identifier: raw.identifier,
            teamKey: raw.team?.key ?? "",
            title: raw.title ?? "",
            description: change.newDescription ?? raw.description ?? "",
          };
          if (!isTemplated(issue, config)) continue;
          if (!judge) {
            refusals.push({ issue, decision: judgeOnlyRefusal(context) });
            await findInReview(raw.team?.id);
            continue;
          }
          let verdicts: Verdict[] = [];
          if (config.key) {
            const c = await call("get_issue_comments", {
              issueId: raw.id,
              first: 100,
            });
            verdicts = readVerdicts(
              (c.comments || []).map((x: LinearJson) => x.body || ""),
              config.key,
            );
          } else {
            logger.error(
              `${label}: OPS_VERDICT_HMAC_KEY is not set, no verdict can be trusted`,
            );
          }
          const decision = decideDone(issue, verdicts, config);
          if (decision.action === "refuse") {
            refusals.push({ issue, decision });
            await findInReview(raw.team?.id);
          } else {
            logger.info(
              `${label}: allowed ${issue.identifier}, ${decision.why}`,
            );
          }
        }
      } catch (error) {
        if (config.mode === "enforce") {
          logger.error(`${label}: verdict lookup failed, refusing`, error);
          return markRefused({
            content: [
              {
                type: "text",
                text:
                  "Refused: the gateway could not check the judge verdict for this Done change " +
                  `(${error instanceof Error ? error.message : String(error)}). ` +
                  "Move the ticket to In Review instead and stop; the judge moves passing tickets to Done.",
              },
            ],
            isError: true,
          });
        }
        logger.error(
          `${label}: verdict lookup failed, passing through (report-only)`,
          error,
        );
        return handler(request, context);
      }

      if (!refusals.length) return handler(request, context);
      const text = refusalText(refusals, inReview);
      // info and error reach the pod log at LOG_LEVEL=info; warn does not.
      if (config.mode === "report") {
        logger.info(
          `${label}: would refuse (report-only): ${text.replace(/\n/g, " | ")}`,
        );
        return handler(request, context);
      }
      logger.info(`${label}: refused: ${text.replace(/\n/g, " | ")}`);
      return markRefused({ content: [{ type: "text", text }], isError: true });
    };
  };
}
