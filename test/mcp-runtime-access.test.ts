import { describe, expect, test } from "bun:test";
import {
  authorizeRuntimeRead,
  RUNTIME_READ_SCOPE,
  type McpGrant,
  type McpMember,
} from "../src/outside-requests";

const now = new Date("2026-12-21T16:00:00.000Z");
const grant: McpGrant = {
  id: "grant-1",
  workspaceId: "ws-1",
  userId: "user-1",
  clientId: "https://claude.ai/oauth/claude-code-client-metadata",
  scopes: [RUNTIME_READ_SCOPE],
  repositories: null,
  sessions: null,
  expiresAt: "2026-12-22T16:00:00.000Z",
  revokedAt: null,
};
const member: McpMember = {
  workspaceId: "ws-1",
  userId: "user-1",
  usable: true,
  repositories: ["acme/platform", "Acme/Docs"],
};

describe("runtime read authorization", () => {
  test("a usable member's grant reads the member's own repositories", () => {
    const result = authorizeRuntimeRead(grant, member, { now });
    expect(result).toEqual({
      ok: true,
      scope: {
        workspaceId: "ws-1",
        userId: "user-1",
        grantId: "grant-1",
        clientId: grant.clientId,
        repositories: ["acme/docs", "acme/platform"],
        sessions: null,
        write: false,
        scopes: ["paws:runtime:read"],
        startRepositories: [],
        grantRepositories: null,
      },
    });
  });

  test("a grant narrowed to repositories never widens past the member's access", () => {
    const result = authorizeRuntimeRead(
      { ...grant, repositories: ["acme/platform", "acme/secret"] },
      member,
      { now },
    );
    expect(result.ok && result.scope.repositories).toEqual(["acme/platform"]);
    expect(result.ok && result.scope.grantRepositories).toEqual(["acme/platform", "acme/secret"]);
  });

  test("repository access the member lost since consent is gone on the next request", () => {
    const narrowed = { ...grant, repositories: ["acme/docs"] };
    expect(authorizeRuntimeRead(narrowed, member, { now }).ok).toBe(true);
    const result = authorizeRuntimeRead(
      narrowed,
      { ...member, repositories: ["acme/platform"] },
      { now },
    );
    expect(result.ok && result.scope.repositories).toEqual([]);
  });

  test("a write grant keeps only the advance-approved starts the member can still see", () => {
    const result = authorizeRuntimeRead(
      {
        ...grant,
        scopes: [...grant.scopes, "paws:work:write"],
        startRepositories: ["ACME/platform", "acme/secret"],
      },
      member,
      { now },
    );
    expect(result.ok && result.scope.write).toBe(true);
    expect(result.ok && result.scope.startRepositories).toEqual(["acme/platform"]);
  });

  test("an admin role gives no wider read", () => {
    const admin = { ...member, role: "admin", repositories: [] } as McpMember;
    const result = authorizeRuntimeRead(grant, admin, { now });
    expect(result.ok && result.scope.repositories).toEqual([]);
  });

  test("unknown, revoked and expired grants are refused", () => {
    expect(authorizeRuntimeRead(null, member, { now })).toEqual({
      ok: false,
      reason: "unknown_grant",
    });
    expect(
      authorizeRuntimeRead({ ...grant, revokedAt: "2026-12-21T15:59:59.000Z" }, member, { now }),
    ).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect(
      authorizeRuntimeRead({ ...grant, expiresAt: now.toISOString() }, member, { now }),
    ).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(authorizeRuntimeRead({ ...grant, expiresAt: "not a time" }, member, { now })).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  test("a removed or revoked member is refused even with a live grant", () => {
    expect(authorizeRuntimeRead(grant, { ...member, usable: false }, { now })).toEqual({
      ok: false,
      reason: "member_inactive",
    });
    expect(authorizeRuntimeRead(grant, null, { now })).toEqual({
      ok: false,
      reason: "member_inactive",
    });
  });

  test("a grant read against another member or workspace is refused", () => {
    expect(authorizeRuntimeRead(grant, { ...member, userId: "user-2" }, { now })).toEqual({
      ok: false,
      reason: "workspace_mismatch",
    });
    expect(authorizeRuntimeRead(grant, { ...member, workspaceId: "ws-2" }, { now })).toEqual({
      ok: false,
      reason: "workspace_mismatch",
    });
  });

  test("a grant without the runtime read scope is refused", () => {
    expect(authorizeRuntimeRead({ ...grant, scopes: ["paws:work:add"] }, member, { now })).toEqual({
      ok: false,
      reason: "insufficient_scope",
    });
  });
});
