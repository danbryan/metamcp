/**
 * Resolves an authenticated request's consumer to a human-readable identity
 * (api-key name like "Tara connector", or the OAuth user's email). Imported
 * ONLY by the router layer (which always runs with a live DB) — never by the
 * audit middleware, so the middleware's module graph stays DB-free for tests.
 *
 * Results are cached per (method, id): names/emails change rarely and a tool
 * call shouldn't pay a DB round-trip for identity it just looked up.
 */
import { eq } from "drizzle-orm";

import { db } from "../../db/index";
import { apiKeysTable, usersTable } from "../../db/schema";
import { MetaMCPHandlerContext } from "./metamcp-middleware/functional-middleware";

export interface ClientIdentity {
  /** Human-readable label: api-key name (e.g. "Tara connector") or OAuth user email. */
  name: string;
  /** Stable id: api_keys.uuid or the OAuth user_id. */
  id?: string;
  method?: "api_key" | "oauth";
  /** Agent role: the key's role column, else its name. OAuth: the user label. */
  role?: string;
}

export interface RequestAuthIdentity {
  authMethod?: string;
  apiKeyUuid?: string;
  // Stamped by authenticateApiKey from the row it just validated, so they are
  // current for this request and need no lookup.
  apiKeyName?: string;
  apiKeyRole?: string;
  apiKeyUserId?: string;
  oauthUserId?: string;
}

const nameCache = new Map<string, string>();
const short = (id: string) => id.slice(0, 8);

export async function resolveClientIdentity(
  auth: RequestAuthIdentity,
): Promise<ClientIdentity | undefined> {
  if (auth.authMethod === "api_key" && auth.apiKeyUuid) {
    if (auth.apiKeyName) {
      return {
        name: auth.apiKeyName,
        id: auth.apiKeyUuid,
        method: "api_key",
        role: auth.apiKeyRole || auth.apiKeyName,
      };
    }
    const cacheKey = `api_key:${auth.apiKeyUuid}`;
    let name = nameCache.get(cacheKey);
    if (name === undefined) {
      try {
        const [row] = await db
          .select({ name: apiKeysTable.name })
          .from(apiKeysTable)
          .where(eq(apiKeysTable.uuid, auth.apiKeyUuid));
        name = row?.name || `api-key ${short(auth.apiKeyUuid)}`;
        nameCache.set(cacheKey, name);
      } catch {
        name = `api-key ${short(auth.apiKeyUuid)}`;
      }
    }
    return { name, id: auth.apiKeyUuid, method: "api_key", role: name };
  }

  if (auth.authMethod === "oauth" && auth.oauthUserId) {
    const cacheKey = `oauth:${auth.oauthUserId}`;
    let name = nameCache.get(cacheKey);
    if (name === undefined) {
      try {
        const [row] = await db
          .select({ name: usersTable.name, email: usersTable.email })
          .from(usersTable)
          .where(eq(usersTable.id, auth.oauthUserId));
        name = row?.email || row?.name || `user ${short(auth.oauthUserId)}`;
        nameCache.set(cacheKey, name);
      } catch {
        name = `user ${short(auth.oauthUserId)}`;
      }
    }
    return { name, id: auth.oauthUserId, method: "oauth", role: name };
  }

  return undefined;
}

/**
 * Write the caller onto a proxy handler context. Every field is overwritten,
 * so a pooled instance never keeps a previous consumer's identity.
 */
export function stampClientIdentity(
  context: MetaMCPHandlerContext,
  identity: ClientIdentity | undefined,
  endpointName: string | undefined,
): void {
  context.clientName = identity?.name;
  context.clientId = identity?.id;
  context.clientMethod = identity?.method;
  context.clientRole = identity?.role;
  context.endpointName = endpointName;
}
