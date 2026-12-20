import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { openToolGrants, type ToolContext, type ToolRequest } from "../src/tool-grants";
import { tempHome } from "./helpers";
import { sqlRows, tempStore } from "./pglite";

const SECRET = "sk-SENTINEL-tool-grants";
const RESOURCE = "PAWS-SENTINEL-1";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function world() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  const at = Date.now();
  const [w1, w2, maya] = [ulid(), ulid(), ulid()];
  await db.run(function* (q) {
    for (const id of [w1, w2])
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id, linearOrganizationId: `org-${id}`, name: "Acme", createdAt: at }),
      );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: maya, linearUserId: `lin-${maya}`, name: "Maya", email: "m@acme.test" }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: w1,
        userId: maya,
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: at,
      }),
    );
  });
  const flag = { on: true };
  const clock = { at };
  const enabled = async () => flag.on;
  const connections = openConnections({ db, secretsDir: join(tempHome(), "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled, now: () => clock.at });
  const connect = (workspaceId: string, memberId: string | null = null) =>
    connections.connect(
      { workspaceId, memberId },
      {
        provider: "sentry",
        identityKind: memberId === null ? "provider_key" : "personal_grant",
        endpoint: "https://sentry.example/api",
        secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
        actorId: null,
      },
    );
  const shared = await connect(w1);
  const context = (over: Partial<ToolContext> = {}): ToolContext => ({
    workspaceId: w1,
    actor: { kind: "member", memberId: maya },
    destination: { kind: "planning" },
    modelProvider: "runner",
    requestId: "req-maya",
    ...over,
  });
  const operation = "sentry.get_issue";
  const read: ToolRequest = { provider: "sentry", operation, resource: RESOURCE };
  const grantPlanning = (over: Record<string, string> = {}) =>
    grants.grant(w1, {
      connectionId: shared.id,
      destination: "planning",
      operation: "sentry.get_issue",
      resource: RESOURCE,
      modelProvider: "runner",
      ...over,
    });
  const fixture = { db, w1, w2, maya, flag, clock, grants, shared, connect };
  return { ...fixture, context, read, grantPlanning };
}

test("planning has no shared reads until an admin grants one", async () => {
  const w = await world();
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  await w.grantPlanning();
  expect(await w.grants.authorize(w.context(), w.read)).toMatchObject({ resource: RESOURCE });
});

test("another destination, model, resource or operation is denied without a reason", async () => {
  const w = await world();
  await w.grantPlanning();
  const denied = [
    await w.grants.authorize(w.context({ destination: { kind: "code" } }), w.read),
    await w.grants.authorize(w.context({ modelProvider: "openai" }), w.read),
    await w.grants.authorize(w.context(), { ...w.read, resource: "PAWS-2" }),
    await w.grants.authorize(w.context(), { ...w.read, operation: "sentry.list_issues" }),
    await w.grants.authorize(w.context(), { ...w.read, operation: "sentry.delete_issue" }),
    await w.grants.authorize(w.context(), { ...w.read, resource: "*" }),
  ];
  expect(denied).toEqual([null, null, null, null, null, null]);
});

test("forged actor fields in the request do not change the authenticated audit actor", async () => {
  const w = await world();
  await w.grantPlanning();
  const forged = { ...w.read, actor: "member:admin", workspaceId: w.w2 };
  const dependency = await w.grants.authorize(w.context(), forged as ToolRequest);
  expect(dependency).toMatchObject({ connectionId: w.shared.id });
  const audit = await sqlRows<{ actor: string; workspace_id: string }>(
    w.db,
    "SELECT actor, workspace_id FROM tool_grant_audit",
  );
  expect(audit).toEqual([{ actor: `member:${w.maya}`, workspace_id: w.w1 }]);
});

test("a revoked grant stops the next invocation and fails the publication recheck", async () => {
  const w = await world();
  const grant = await w.grantPlanning();
  const dependency = await w.grants.authorize(w.context(), w.read);
  expect(await w.grants.recheck(w.context(), [dependency!], "publication")).toBe(true);
  expect(await w.grants.revoke(w.w1, grant.id)).toBe(true);
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  expect(await w.grants.recheck(w.context(), [dependency!], "publication")).toBe(false);
  expect(await w.grants.recheck(w.context(), [dependency!], "reuse")).toBe(false);
});

test("revoking and reading grants work with the switch off; deciding fails closed", async () => {
  const w = await world();
  const grant = await w.grantPlanning();
  w.flag.on = false;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  await expect(w.grantPlanning({ resource: "PAWS-2" })).rejects.toThrow("off");
  expect(await w.grants.list(w.w1)).toHaveLength(1);
  expect(await w.grants.revoke(w.w1, grant.id)).toBe(true);
  w.flag.on = true;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
});

test("grants and lookups never cross workspaces", async () => {
  const w = await world();
  await w.grantPlanning();
  const other = await w.connect(w.w2);
  await expect(w.grantPlanning({ connectionId: other.id })).rejects.toThrow("No such");
  expect(await w.grants.authorize(w.context({ workspaceId: w.w2 }), w.read)).toBeNull();
  expect(await w.grants.list(w.w2)).toEqual([]);
  const [grant] = await w.grants.list(w.w1);
  expect(await w.grants.revoke(w.w2, grant!.id)).toBe(false);
});

test("a member's private OAuth connection cannot be granted to a workspace runner", async () => {
  const w = await world();
  const personal = await w.connect(w.w1, w.maya);
  await expect(w.grantPlanning({ connectionId: personal.id })).rejects.toThrow("No such");
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
});

test("planning and code grants are independent and only go to runners", async () => {
  const w = await world();
  await expect(w.grantPlanning({ modelProvider: "openai" })).rejects.toThrow("runners");
  const planning = await w.grantPlanning();
  const code = w.context({ destination: { kind: "code" } });
  expect(await w.grants.authorize(w.context(), w.read)).toMatchObject({ grantId: planning.id });
  expect(await w.grants.authorize(code, w.read)).toBeNull();
  const codeGrant = await w.grantPlanning({ destination: "code" });
  expect(await w.grants.authorize(code, w.read)).toMatchObject({ grantId: codeGrant.id });
});

test("the audit keeps allowed and denied decisions without payloads, for 30 days", async () => {
  const w = await world();
  await w.grantPlanning();
  const old = w.clock.at;
  await w.grants.authorize(w.context({ requestId: "req-old" }), w.read);
  w.clock.at = old + 31 * 86_400_000;
  const dependency = await w.grants.authorize(w.context(), w.read);
  w.clock.at += 1;
  await w.grants.authorize(w.context(), { ...w.read, resource: "PAWS-2" });
  w.clock.at += 1;
  await w.grants.recheck(w.context(), [dependency!], "publication");
  w.clock.at += 1;
  const forged = `sentry.get_issue ${"SECRET-PAYLOAD ".repeat(500)}`;
  expect(await w.grants.authorize(w.context(), { ...w.read, operation: forged })).toBeNull();
  const rows = await w.grants.audit(w.w1);
  expect(rows.map((row) => [row.surface, row.decision, row.reason])).toEqual([
    ["tool", "deny", "operation"],
    ["publication", "allow", "granted"],
    ["tool", "deny", "no_grant"],
    ["tool", "allow", "granted"],
  ]);
  const stored = JSON.stringify(await sqlRows(w.db, "SELECT * FROM tool_grant_audit"));
  expect(rows[0]!.operation).toBe("invalid");
  for (const payload of [RESOURCE, "PAWS-2", SECRET, "req-old", "SECRET-PAYLOAD"])
    expect(stored).not.toContain(payload);
  const columns = "actor connectionId createdAt decision durationMs id operation reason";
  expect(Object.keys(rows[0]!).sort().join(" ")).toBe(`${columns} requestId surface workspaceId`);
});

test("a recheck of an answer that read nothing still needs the switch and an allowed runner", async () => {
  const w = await world();
  // Same-millisecond ULIDs sort randomly, so each decision gets its own createdAt.
  expect(await w.grants.recheck(w.context(), [], "publication")).toBe(true);
  w.clock.at += 1;
  expect(await w.grants.recheck(w.context({ modelProvider: "openai" }), [], "reuse")).toBe(false);
  w.flag.on = false;
  w.clock.at += 1;
  expect(await w.grants.recheck(w.context(), [], "publication")).toBe(false);
  const rows = await w.grants.audit(w.w1);
  expect(rows.map((row) => [row.operation, row.decision, row.reason])).toEqual([
    ["none", "deny", "disabled"],
    ["none", "deny", "model"],
    ["none", "allow", "nothing_read"],
  ]);
});
