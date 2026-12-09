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
 *
 * Recognition: a ticket in a gated team is templated when its title is
 * `YYYY-MM: <template title>`, or when its description still carries what
 * prepare_month.py writes (a first line `## <template title>` and the
 * template's `Owner:` line, parent line or closing section). The description
 * is the fallback because
 * the Linear tools return neither the issue history nor its creator.
 *
 * Protected fields: a call that would make a templated ticket stop being
 * recognised (a title that no longer matches, a move out of the gated team,
 * a description without the template marker while the title no longer
 * matches) or that trashes or deletes it is refused for every caller except a
 * judge key, in update, bulk update and delete calls alike. Without judge
 * keys it is refused for every caller.
 *
 * Override (OPS_DONE_GATE_OVERRIDE_USERS, comma-separated Linear user ids):
 * a comment by one of those users whose body starts with `Override:` lets
 * any caller move the ticket to a completed state while it is newer than the
 * newest failing judge result. Unset means no override is honoured.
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
  // Linear user ids whose `Override:` comment permits a completed state.
  overrideUsers?: string[] | null;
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
    overrideUsers: (() => {
      const ids = list(env.OPS_DONE_GATE_OVERRIDE_USERS, ",", []);
      return ids.length ? ids : null;
    })(),
  };
}

/** Whether this call came from a key named in the judge list. False when no list is set. */
export function isListedJudge(
  context: Pick<
    MetaMCPHandlerContext,
    "clientMethod" | "clientName" | "clientId"
  >,
  config: Pick<DoneGateConfig, "judgeKeys">,
): boolean {
  return !!config.judgeKeys && isJudgeCaller(context, config);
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

/** `YYYY-MM: <template title>`, the form the judge looks tickets up by. */
export function titleTemplated(
  title: string | null | undefined,
  config: Pick<DoneGateConfig, "titles">,
) {
  const m = /^\d{4}-\d\d: (.*)$/.exec((title ?? "").trim());
  return !!m && config.titles.includes(m[1].trim());
}

// The line under the heading in every monthly template (`Owner: Dan | ...`),
// the parent's line, and the section prepare_month.py now appends. Agents
// rewrite descriptions, so any one of them is enough.
const TEMPLATE_BODY_LINE =
  /^(?:Owner: |Parent ticket for recurring monthly|##\s+Closing this ticket\s*$)/m;

/**
 * What prepare_month.py writes into the description: the template body opens
 * with `## <title>` (the parent's is `## YYYY-MM Monthly Operations`, some add
 * a parenthetical such as `(all 5 entities)`), followed by an `Owner:` line,
 * the parent line, or the appended `## Closing this ticket` section. Both the
 * heading and one of those lines are required, so an ad hoc ticket that
 * happens to open with `## Payroll` is not caught.
 */
export function markerTemplated(
  description: string | null | undefined,
  config: Pick<DoneGateConfig, "titles">,
) {
  const text = (description ?? "").replace(/\r\n/g, "\n");
  if (!TEMPLATE_BODY_LINE.test(text)) return false;
  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const m = /^##\s+(?:\d{4}-\d\d:?\s+)?(.+?)\s*$/.exec(first.trim());
  if (!m) return false;
  const heading = m[1].replace(/\s*\([^)]*\)\s*$/, "").trim();
  return config.titles.includes(heading);
}

export function isTemplated(issue: GateIssue, config: DoneGateConfig) {
  if (!config.teams.includes(issue.teamKey)) return false;
  return (
    titleTemplated(issue.title, config) ||
    markerTemplated(issue.description, config)
  );
}

export interface GateComment {
  body: string;
  createdAt: string;
  user?: { id?: string; email?: string } | null;
  botActor?: unknown;
  externalUser?: unknown;
  onBehalfOf?: unknown;
}

export interface Override {
  at: string;
  reason: string;
  userId: string;
}

const OVERRIDE = /^override:\s*([\s\S]*)$/i;
// The judge's unsigned review comments (ops_review_runner.py). Counting a
// forged one only makes an override harder to use, never easier.
const JUDGE_SETBACK = /^(?:Judge: not done yet\.|Judge: needs confirmation\.)/;

const time = (s: string | null | undefined) => {
  const t = Date.parse(s ?? "");
  return Number.isFinite(t) ? t : 0;
};

/**
 * Dan's override, when it stands: the newest `Override:` comment by one of the
 * configured user ids that is newer than the newest failing judge result
 * (a signed non-pass verdict for this issue, or a judge review comment).
 *
 * The author is taken from Linear's comment.user.id, never from a name, and a
 * comment written through an app (botActor, externalUser, onBehalfOf, or an
 * @oauthapp.linear.app user) never counts. This is only trustworthy once Dan's
 * personal Linear API key is out of every agent's reach: a key that writes as
 * Dan writes comments Linear attributes to Dan. Do not weaken the check to
 * make up for that; remove the key instead.
 */
export function standingOverride(
  issue: Pick<GateIssue, "id" | "identifier">,
  comments: GateComment[],
  verdicts: Verdict[],
  config: Pick<DoneGateConfig, "overrideUsers">,
): Override | null {
  const users = config.overrideUsers;
  if (!users || !users.length) return null;
  let best: Override | null = null;
  for (const c of comments) {
    const uid = c.user?.id;
    if (!uid || !users.includes(uid)) continue;
    if (c.botActor || c.externalUser || c.onBehalfOf) continue;
    if ((c.user?.email ?? "").toLowerCase().endsWith("@oauthapp.linear.app"))
      continue;
    const m = OVERRIDE.exec((c.body || "").trim());
    if (!m) continue;
    if (!best || time(c.createdAt) > time(best.at)) {
      best = { at: c.createdAt, reason: m[1].trim(), userId: uid };
    }
  }
  if (!best) return null;
  let setback = 0;
  for (const v of verdicts) {
    if (v.issue !== issue.id || v.ident !== issue.identifier) continue;
    if (v.verdict !== "pass") setback = Math.max(setback, time(v.judged_at));
  }
  for (const c of comments) {
    if (JUDGE_SETBACK.test((c.body || "").trimStart())) {
      setback = Math.max(setback, time(c.createdAt));
    }
  }
  return time(best.at) > setback ? best : null;
}

/** The decision for one issue moving to a completed state. */
export function decideDone(
  issue: GateIssue,
  verdicts: Verdict[],
  config: DoneGateConfig,
  templated = isTemplated(issue, config),
): GateDecision {
  if (!templated) {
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

/** Why a change to a templated ticket is refused, or null when it keeps it recognisable. */
export function protectedChangeWhy(
  before: GateIssue & { teamId?: string },
  change: Pick<
    IssueCall,
    "newTitle" | "newDescription" | "newTeam" | "trashed" | "deleting"
  >,
  config: DoneGateConfig,
): string | null {
  if (!isTemplated(before, config)) return null;
  if (change.deleting) return "this call deletes it";
  if (change.trashed) return "this call moves it to the trash";
  if (
    change.newTeam !== null &&
    change.newTeam !== before.teamId &&
    change.newTeam !== before.teamKey &&
    !config.teams.includes(change.newTeam)
  ) {
    return `this call moves it out of the ${before.teamKey} team`;
  }
  const title = change.newTitle ?? before.title;
  if (titleTemplated(before.title, config) && !titleTemplated(title, config)) {
    return `this call renames it to "${title}", which the judge no longer finds as a monthly ticket`;
  }
  const after: GateIssue = {
    ...before,
    title,
    description: change.newDescription ?? before.description,
  };
  if (!isTemplated(after, config)) {
    return "this call removes the template heading it is recognised by";
  }
  return null;
}

export function protectedRefusalText(
  refusals: Array<{ issue: GateIssue; why: string }>,
) {
  const lines = [
    "Refused: a templated monthly Operations ticket keeps its title, team and template text, so the judge and the Done gate keep recognising it.",
  ];
  for (const { issue, why } of refusals) {
    lines.push(`${issue.identifier} ("${issue.title}"): ${why}.`);
  }
  lines.push(
    "What to do: leave the title as `YYYY-MM: <template title>`, keep the ticket in its team and keep the template heading and the `Owner:` line under it. " +
      "Every other edit (boxes, evidence, comments, due date) is fine. If it truly needs renaming, moving or deleting, ask Dan.",
  );
  return lines.join("\n");
}

interface IssueCall {
  tool: (name: string) => string;
  /** The same read under the other naming: the Linear server's real tools are `linear_<name>`, exposed by override
   * as `<name>`, so a call to a name the namespace does not have (`linear__save_issue`) arrives here unmapped. */
  altTool: (name: string) => string;
  ids: string[];
  stateId: string | null;
  stateName: string | null;
  newTitle: string | null;
  newDescription: string | null;
  newTeam: string | null;
  trashed: boolean;
  deleting: boolean;
}

/** The Linear issue update or delete being called, or null for any other call. */
function issueCall(request: CallToolRequest): IssueCall | null {
  const parsed = parseToolName(request.params.name);
  if (!parsed) return null;
  const tail = parsed.originalToolName;
  const prefix = tail.startsWith("linear_") ? "linear_" : "";
  const base = tail.slice(prefix.length);
  const args = (request.params.arguments || {}) as LinearJson;
  let ids: string[] = [];
  let fields: LinearJson = {};
  let deleting = false;
  if (base === "bulk_update_issues") {
    ids = Array.isArray(args.issueIds) ? args.issueIds.map(String) : [];
    fields = args.update || {};
  } else if (base === "update_issue" || base === "save_issue") {
    ids = args.id ? [String(args.id)] : [];
    fields = args;
  } else if (base === "delete_issue") {
    ids = args.id ? [String(args.id)] : [];
    deleting = true;
  } else if (base === "delete_issues") {
    ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
    deleting = true;
  } else {
    return null;
  }
  const stateId = fields.stateId ?? null;
  const stateName = typeof fields.state === "string" ? fields.state : null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const call: IssueCall = {
    tool: (name: string) => `${parsed.serverName}__${prefix}${name}`,
    altTool: (name: string) =>
      `${parsed.serverName}__${prefix ? "" : "linear_"}${name}`,
    ids,
    stateId: stateId ? String(stateId) : null,
    stateName,
    newTitle: str(fields.title),
    newDescription: str(fields.description),
    newTeam: str(fields.teamId) ?? str(fields.team),
    trashed: fields.trashed === true,
    deleting,
  };
  if (!ids.length) return null;
  const touches =
    call.stateId ||
    call.stateName ||
    call.newTitle !== null ||
    call.newDescription !== null ||
    call.newTeam !== null ||
    call.trashed ||
    call.deleting;
  return touches ? call : null;
}

/**
 * Whether a call could make a ticket stop being recognised. A rename to
 * another templated title, or a description that still carries the marker,
 * with no team move, cannot, so those skip the issue read.
 */
function mayDefeatRecognition(call: IssueCall, config: DoneGateConfig) {
  if (call.deleting || call.trashed || call.newTeam !== null) return true;
  if (call.newTitle !== null && !titleTemplated(call.newTitle, config))
    return true;
  if (
    call.newDescription !== null &&
    !markerTemplated(call.newDescription, config)
  )
    return true;
  return false;
}

export function createDoneGateCallToolMiddleware(
  config: DoneGateConfig = doneGateConfigFromEnv(),
): CallToolMiddleware {
  return (handler: CallToolHandler) => {
    return async (request, context: MetaMCPHandlerContext) => {
      if (config.mode === "off") return handler(request, context);
      const change = issueCall(request);
      if (!change) return handler(request, context);
      const guardFields =
        !isListedJudge(context, config) && mayDefeatRecognition(change, config);
      const setsState = !!(change.stateId || change.stateName);
      if (!guardFields && !setsState) return handler(request, context);

      const unknownTool = (e: unknown) =>
        /Unknown tool/.test(e instanceof Error ? e.message : String(e));
      const send = (tool: string, args: Record<string, unknown>) =>
        handler(
          {
            method: "tools/call",
            params: { name: tool, arguments: args },
          } as CallToolRequest,
          context,
        );
      const call = async (name: string, args: Record<string, unknown>) => {
        // The gate's own reads skip the override mapping, so the name the caller used decides which form reaches
        // the server. Try the other form before giving up, so a misnamed update still gets a real check.
        let r: CallToolResult;
        try {
          r = await send(change.tool(name), args);
          if (r.isError && unknownTool(JSON.stringify(r.content))) {
            r = await send(change.altTool(name), args);
          }
        } catch (error) {
          if (!unknownTool(error)) throw error;
          r = await send(change.altTool(name), args);
        }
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
      const guarded: Array<{ issue: GateIssue; why: string }> = [];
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
        let completing = false;
        if (setsState) {
          const want = (change.stateId ?? change.stateName ?? "").toLowerCase();
          const match = (s: StateRow) =>
            s.id === want || s.name.toLowerCase() === want;
          let target = (await states()).find(match);
          if (!target) {
            clearDoneGateCache();
            target = (await states()).find(match);
          }
          if (!target) throw new Error(`unknown target state ${want}`);
          completing = target.type === "completed";
        }
        if (!guardFields && !completing) return handler(request, context);

        for (const id of change.ids) {
          const raw = (await call("get_issue", { id })).issue;
          const before: GateIssue & { teamId?: string } = {
            id: raw.id,
            identifier: raw.identifier,
            teamKey: raw.team?.key ?? "",
            teamId: raw.team?.id,
            title: raw.title ?? "",
            description: raw.description ?? "",
          };
          if (guardFields) {
            const why = protectedChangeWhy(before, change, config);
            if (why) guarded.push({ issue: before, why });
          }
          if (!completing) continue;
          const after: GateIssue = {
            ...before,
            title: change.newTitle ?? before.title,
            description: change.newDescription ?? before.description,
          };
          // A call that renames and closes at once is judged as the ticket it was.
          const templated =
            isTemplated(before, config) || isTemplated(after, config);
          if (!templated) continue;
          let comments: GateComment[] = [];
          if (judge || config.overrideUsers?.length) {
            const c = await call("get_issue_comments", {
              issueId: raw.id,
              first: 100,
            });
            comments = (c.comments || []).map((x: LinearJson) => ({
              body: x.body || "",
              createdAt: x.createdAt || "",
              user: x.user ?? null,
              botActor: x.botActor ?? null,
              externalUser: x.externalUser ?? null,
              onBehalfOf: x.onBehalfOf ?? null,
            }));
          }
          let verdicts: Verdict[] = [];
          if (config.key) {
            verdicts = readVerdicts(
              comments.map((x) => x.body),
              config.key,
            );
          } else if (judge) {
            logger.error(
              `${label}: OPS_VERDICT_HMAC_KEY is not set, no verdict can be trusted`,
            );
          }
          const override = standingOverride(after, comments, verdicts, config);
          if (override) {
            logger.info(
              `${label}: allowed ${after.identifier} on the override by ${override.userId} at ${override.at}`,
            );
            continue;
          }
          if (!judge) {
            refusals.push({
              issue: after,
              decision: judgeOnlyRefusal(context),
            });
            await findInReview(raw.team?.id);
            continue;
          }
          const decision = decideDone(after, verdicts, config, true);
          if (decision.action === "refuse") {
            refusals.push({ issue: after, decision });
            await findInReview(raw.team?.id);
          } else {
            logger.info(
              `${label}: allowed ${after.identifier}, ${decision.why}`,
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
                  "Refused: the gateway could not check this change against the Done gate " +
                  `(${error instanceof Error ? error.message : String(error)}). ` +
                  "If you were closing the ticket, move it to In Review instead and stop; the judge moves passing tickets to Done.",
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

      if (!refusals.length && !guarded.length) return handler(request, context);
      const text = [
        ...(guarded.length ? [protectedRefusalText(guarded)] : []),
        ...(refusals.length ? [refusalText(refusals, inReview)] : []),
      ].join("\n");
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
