/**
 * The caller identity that tool middleware reads: key name, key uuid, auth
 * method, role and endpoint, written onto the proxy handler context.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MetaMCPHandlerContext } from "./metamcp-middleware/functional-middleware";

const { selectMock } = vi.hoisted(() => ({ selectMock: vi.fn() }));

// A db whose select chain resolves to whatever the test queues.
vi.mock("../../db/index", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => selectMock() }),
    }),
  },
}));

const { resolveClientIdentity, stampClientIdentity } = await import(
  "./consumer-identity-resolver"
);

beforeEach(() => {
  selectMock.mockReset();
});

describe("resolveClientIdentity", () => {
  it("uses the name and role authenticateApiKey stamped, with no lookup", async () => {
    const identity = await resolveClientIdentity({
      authMethod: "api_key",
      apiKeyUuid: "aaaaaaaa-0000-4000-8000-000000000001",
      apiKeyName: "ops-judge",
      apiKeyRole: "judge",
    });
    expect(identity).toEqual({
      name: "ops-judge",
      id: "aaaaaaaa-0000-4000-8000-000000000001",
      method: "api_key",
      role: "judge",
    });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("falls back to a lookup by uuid and uses the name as the role", async () => {
    selectMock.mockResolvedValue([{ name: "legacy key" }]);
    const identity = await resolveClientIdentity({
      authMethod: "api_key",
      apiKeyUuid: "aaaaaaaa-0000-4000-8000-000000000002",
    });
    expect(identity).toEqual({
      name: "legacy key",
      id: "aaaaaaaa-0000-4000-8000-000000000002",
      method: "api_key",
      role: "legacy key",
    });
  });

  it("is undefined for an unauthenticated request", async () => {
    expect(await resolveClientIdentity({})).toBeUndefined();
  });
});

describe("stampClientIdentity", () => {
  it("writes every identity field and the endpoint", () => {
    const ctx: MetaMCPHandlerContext = { namespaceUuid: "ns", sessionId: "s" };
    stampClientIdentity(
      ctx,
      { name: "ops-worker", id: "k1", method: "api_key", role: "worker" },
      "ops-worker",
    );
    expect(ctx).toMatchObject({
      clientName: "ops-worker",
      clientId: "k1",
      clientMethod: "api_key",
      clientRole: "worker",
      endpointName: "ops-worker",
    });
  });

  it("clears a previous caller from a reused context", () => {
    const ctx: MetaMCPHandlerContext = {
      namespaceUuid: "ns",
      sessionId: "s",
      clientName: "ops-judge",
      clientId: "k0",
      clientMethod: "api_key",
      clientRole: "judge",
      endpointName: "ops-judge",
    };
    stampClientIdentity(ctx, undefined, "public");
    expect(ctx.clientName).toBeUndefined();
    expect(ctx.clientId).toBeUndefined();
    expect(ctx.clientMethod).toBeUndefined();
    expect(ctx.clientRole).toBeUndefined();
    expect(ctx.endpointName).toBe("public");
  });
});
