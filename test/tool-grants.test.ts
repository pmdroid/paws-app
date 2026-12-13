import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { openToolGrants, type ToolContext, type ToolRequest } from "../src/tool-grants";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";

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
  const approve = (binding: Record<string, unknown>) =>
    sqlRun(
      db,
      "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [`slack.channel:${w1}`, JSON.stringify(binding)],
    );
  await approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 2 });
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
  const context = (over: Partial<ToolContext> = {}, user = "SMAYA"): ToolContext => ({
    workspaceId: w1,
    actor: { kind: "slack_channel", teamId: "T0ONE", slackUserId: user },
    destination: {
      kind: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      external: false,
      generation: 1,
      revision: 2,
    },
    modelProvider: "anthropic",
    requestId: `req-${user}`,
    ...over,
  });
  const operation = "sentry.get_issue";
  const read: ToolRequest = { provider: "sentry", operation, resource: RESOURCE };
  const grantChannel = (over: Record<string, string> = {}) =>
    grants.grant(w1, {
      connectionId: shared.id,
      destination: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      operation: "sentry.get_issue",
      resource: RESOURCE,
      modelProvider: "anthropic",
      ...over,
    });
  const fixture = { db, w1, w2, maya, approve, flag, clock, grants, shared, connect };
  return { ...fixture, context, read, grantChannel };
}

test("a channel has no shared reads until an admin grants one", async () => {
  const w = await world();
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  await w.grantChannel();
  expect(await w.grants.authorize(w.context(), w.read)).toMatchObject({ resource: RESOURCE });
});

test("two people in the approved channel get identical shared reads, linked or not", async () => {
  const w = await world();
  await w.grantChannel();
  const unlinked = await w.grants.authorize(w.context({}, "SNEW"), w.read);
  const linked = await w.grants.authorize(
    w.context({ actor: { kind: "slack_channel", teamId: "T0ONE", slackUserId: "SMAYA" } }),
    w.read,
  );
  expect(unlinked).not.toBeNull();
  expect(linked).toEqual(unlinked);
});

test("another channel, model, resource or operation is denied without a reason", async () => {
  const w = await world();
  await w.grantChannel();
  const other = {
    kind: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0TWO",
    external: false,
    generation: 1,
    revision: 2,
  };
  const denied = [
    await w.grants.authorize(
      w.context({ destination: other as ToolContext["destination"] }),
      w.read,
    ),
    await w.grants.authorize(w.context({ modelProvider: "openai" }), w.read),
    await w.grants.authorize(w.context(), { ...w.read, resource: "PAWS-2" }),
    await w.grants.authorize(w.context(), { ...w.read, operation: "sentry.list_issues" }),
    await w.grants.authorize(w.context(), { ...w.read, operation: "sentry.delete_issue" }),
    await w.grants.authorize(w.context(), { ...w.read, resource: "*" }),
  ];
  expect(denied).toEqual([null, null, null, null, null, null]);
});

test("forged actor fields in the request change nothing, and a mismatched actor is denied", async () => {
  const w = await world();
  await w.grantChannel();
  const forged = { ...w.read, actor: "member:admin", workspaceId: w.w2, teamId: "TOTHER" };
  const dependency = await w.grants.authorize(w.context({}, "SNEW"), forged as ToolRequest);
  expect(dependency).toMatchObject({ connectionId: w.shared.id });
  const audit = await sqlRows<{ actor: string; workspace_id: string }>(
    w.db,
    "SELECT actor, workspace_id FROM tool_grant_audit",
  );
  expect(audit).toEqual([{ actor: "slack:T0ONE:SNEW", workspace_id: w.w1 }]);
  const otherTeam = { kind: "slack_channel" as const, teamId: "TOTHER", slackUserId: "SNEW" };
  expect(await w.grants.authorize(w.context({ actor: otherTeam }), w.read)).toBeNull();
  const member = { kind: "member" as const, memberId: w.maya };
  expect(await w.grants.authorize(w.context({ actor: member }), w.read)).toBeNull();
});

test("Slack Connect channels and direct messages are denied, and DMs can't be granted", async () => {
  const w = await world();
  await w.grantChannel();
  const external = {
    kind: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0ONE",
    external: true,
    generation: 1,
    revision: 2,
  };
  const shared = w.context({ destination: external as ToolContext["destination"] });
  expect(await w.grants.authorize(shared, w.read)).toBeNull();
  expect(
    await w.grants.authorize(w.context({ destination: { kind: "slack_dm" } }), w.read),
  ).toBeNull();
  await expect(w.grantChannel({ channelId: "D0DM" })).rejects.toThrow("Direct messages");
  await expect(w.grantChannel({ destination: "slack_dm" })).rejects.toThrow("Direct messages");
});

test("a revoked grant stops the next invocation and fails the publication recheck", async () => {
  const w = await world();
  const grant = await w.grantChannel();
  const dependency = await w.grants.authorize(w.context(), w.read);
  expect(await w.grants.recheck(w.context(), [dependency!], "publication")).toBe(true);
  expect(await w.grants.revoke(w.w1, grant.id)).toBe(true);
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  expect(await w.grants.recheck(w.context(), [dependency!], "publication")).toBe(false);
  expect(await w.grants.recheck(w.context(), [dependency!], "reuse")).toBe(false);
});

test("revoking and reading grants work with the switch off; deciding fails closed", async () => {
  const w = await world();
  const grant = await w.grantChannel();
  w.flag.on = false;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  await expect(w.grantChannel({ resource: "PAWS-2" })).rejects.toThrow("off");
  expect(await w.grants.list(w.w1)).toHaveLength(1);
  expect(await w.grants.revoke(w.w1, grant.id)).toBe(true);
  w.flag.on = true;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
});

test("grants and lookups never cross workspaces", async () => {
  const w = await world();
  await w.grantChannel();
  const other = await w.connect(w.w2);
  await expect(w.grantChannel({ connectionId: other.id })).rejects.toThrow("No such");
  expect(await w.grants.authorize(w.context({ workspaceId: w.w2 }), w.read)).toBeNull();
  expect(await w.grants.list(w.w2)).toEqual([]);
  const [grant] = await w.grants.list(w.w1);
  expect(await w.grants.revoke(w.w2, grant!.id)).toBe(false);
});

test("a linked speaker's private OAuth connection can't be granted or used in a shared channel", async () => {
  const w = await world();
  const personal = await w.connect(w.w1, w.maya);
  await expect(w.grantChannel({ connectionId: personal.id })).rejects.toThrow("No such");
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
});

test("channel grants go to API models and planning or code grants to runners", async () => {
  const w = await world();
  await expect(w.grantChannel({ modelProvider: "runner" })).rejects.toThrow("runners");
  const planning = await w.grants.grant(w.w1, {
    connectionId: w.shared.id,
    destination: "planning",
    operation: "sentry.get_issue",
    resource: RESOURCE,
    modelProvider: "runner",
  });
  const member = { kind: "member" as const, memberId: w.maya };
  const runner = {
    actor: member,
    destination: { kind: "planning" as const },
    modelProvider: "runner",
  };
  expect(await w.grants.authorize(w.context(runner), w.read)).toMatchObject({
    grantId: planning.id,
  });
  const code = { ...runner, destination: { kind: "code" as const } };
  expect(await w.grants.authorize(w.context(code), w.read)).toBeNull();
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
});

test("the audit keeps allowed and denied decisions without payloads, for 30 days", async () => {
  const w = await world();
  await w.grantChannel();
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

test("withdrawing or changing the channel approval, or a new installation, stops existing grants", async () => {
  const w = await world();
  await w.grantChannel();
  const dependency = await w.grants.authorize(w.context(), w.read);
  expect(dependency).not.toBeNull();
  await w.approve({ revision: 3 });
  w.clock.at += 1;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  w.clock.at += 1;
  expect(await w.grants.recheck(w.context(), [dependency!], "publication")).toBe(false);
  await w.approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 4 });
  w.clock.at += 1;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  await w.approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 2, revision: 2 });
  w.clock.at += 1;
  expect(await w.grants.authorize(w.context(), w.read)).toBeNull();
  const rows = await w.grants.audit(w.w1);
  expect(rows[0]!.reason).toBe("channel");
});

test("a recheck of an answer that read nothing still needs the switch and an allowed destination", async () => {
  const w = await world();
  // Same-millisecond ULIDs sort randomly, so each decision gets its own createdAt.
  expect(await w.grants.recheck(w.context(), [], "publication")).toBe(true);
  w.clock.at += 1;
  expect(
    await w.grants.recheck(w.context({ destination: { kind: "slack_dm" } }), [], "reuse"),
  ).toBe(false);
  w.flag.on = false;
  w.clock.at += 1;
  expect(await w.grants.recheck(w.context(), [], "publication")).toBe(false);
  const rows = await w.grants.audit(w.w1);
  expect(rows.map((row) => [row.operation, row.decision, row.reason])).toEqual([
    ["none", "deny", "disabled"],
    ["none", "deny", "dm"],
    ["none", "allow", "nothing_read"],
  ]);
});
