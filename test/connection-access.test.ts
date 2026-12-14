import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readSlackAgentGate, useSettingsStore, writeExperimentalSettings } from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { handleConnectionAccessRequest } from "../src/settings";
import type { SlackModelSettings } from "../src/slack-model";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const ORIGIN = "http://127.0.0.1:8787";
const SECRET = "sk-SENTINEL-connection-access";
const PATH = "/api/settings/connections/access";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Allowance = { operation: string; resource: string; grantId: string };
type Listing = {
  channel: { teamId: string; channelId: string } | null;
  grants: { id: string; destination: string; operation: string; resource: string }[];
  preview: { destination: string; closed: string | null; allowed: Allowance[] }[];
};
type Reply = { status: number; body: Record<string, unknown> };

async function world() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const saved = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => saved.release());
  await writeExperimentalSettings(home, { slackAgent: true });
  const at = Date.now();
  const [w1, w2, admin] = [ulid(), ulid(), ulid()];
  await db.run(function* (q) {
    for (const id of [w1, w2])
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id, linearOrganizationId: `org-${id}`, name: "Acme", createdAt: at }),
      );
  });
  const channels: Record<string, string> = { [w1]: "C0ONE", [w2]: "C0TWO" };
  for (const [workspaceId, channelId] of Object.entries(channels))
    await sqlRun(
      db,
      "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [
        `slack.channel:${workspaceId}`,
        JSON.stringify({ teamId: "T0TEAM", channelId, generation: 1, revision: 3 }),
      ],
    );
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const slackModel = {
    read: async () => ({ provider: "anthropic", model: "claude-test", effectiveAgent: "api" }),
  } as unknown as SlackModelSettings;
  const connect = (workspaceId: string) =>
    connections.connect(
      { workspaceId, memberId: null },
      {
        provider: "sentry",
        identityKind: "app_installation",
        endpoint: "https://sentry.example/api",
        externalInstallationId: `inst-${workspaceId}`,
        secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
        actorId: null,
      },
    );
  const call = async (
    workspaceId: string,
    method: string,
    path = PATH,
    body?: unknown,
    role = "admin",
  ): Promise<Reply> => {
    const response = (await handleConnectionAccessRequest(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        home,
        db,
        connections,
        grants,
        slackModel,
        workspaceId,
        csrfToken: "csrf",
        role,
        userId: admin,
      },
    ))!;
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  const context = (workspaceId: string, slackUserId: string): ToolContext => ({
    workspaceId,
    actor: { kind: "slack_channel", teamId: "T0TEAM", slackUserId },
    destination: {
      kind: "slack_channel",
      teamId: "T0TEAM",
      channelId: channels[workspaceId]!,
      external: false,
      generation: 1,
      revision: 3,
    },
    modelProvider: "anthropic",
    requestId: `req-${ulid()}`,
  });
  return { home, w1, w2, call, connect, grants, context };
}

const channelPreview = (listing: Listing) =>
  listing.preview.find((entry) => entry.destination === "slack_channel")!;

test("the channel preview matches each speaker's tool decision in two workspaces, and removing a rule denies the next request", async () => {
  const w = await world();
  const [one, two] = [await w.connect(w.w1), await w.connect(w.w2)];
  const empty = (await w.call(w.w1, "GET")).body as unknown as Listing;
  expect(empty.channel).toEqual({ teamId: "T0TEAM", channelId: "C0ONE" });
  expect(channelPreview(empty)).toMatchObject({ closed: null, allowed: [] });

  const added = await w.call(w.w1, "POST", PATH, {
    connectionId: one.id,
    destination: "slack_channel",
    operation: "sentry.list_issues",
    resource: "project-1",
    modelProvider: "anthropic",
  });
  expect(added.status).toBe(200);
  await w.call(w.w2, "POST", PATH, {
    connectionId: two.id,
    destination: "slack_channel",
    operation: "sentry.get_issue",
    resource: "project-2",
    modelProvider: "anthropic",
  });
  const crossed = await w.call(w.w1, "POST", PATH, {
    connectionId: two.id,
    destination: "planning",
    operation: "sentry.get_issue",
    resource: "project-2",
    modelProvider: "runner",
  });
  expect(crossed.status).toBe(400);

  const candidates = [
    { provider: "sentry", operation: "sentry.list_issues", resource: "project-1" },
    { provider: "sentry", operation: "sentry.get_issue", resource: "project-2" },
  ];
  for (const workspaceId of [w.w1, w.w2]) {
    const listing = (await w.call(workspaceId, "GET")).body as unknown as Listing;
    const shown = channelPreview(listing).allowed.map(({ operation, resource }) => ({
      operation,
      resource,
    }));
    for (const speaker of ["SMAYA", "SLEO"]) {
      const decided = [];
      for (const candidate of candidates)
        if (await w.grants.authorize(w.context(workspaceId, speaker), candidate))
          decided.push({ operation: candidate.operation, resource: candidate.resource });
      expect(decided).toEqual(shown);
    }
    expect(shown).toHaveLength(1);
  }

  const listing = (await w.call(w.w1, "GET")).body as unknown as Listing;
  const rule = listing.grants[0]!;
  expect((await w.call(w.w2, "DELETE", `${PATH}/${rule.id}`)).status).toBe(404);
  const removed = (await w.call(w.w1, "DELETE", `${PATH}/${rule.id}`)).body as unknown as Listing;
  expect(channelPreview(removed).allowed).toEqual([]);
  expect(await w.grants.authorize(w.context(w.w1, "SMAYA"), candidates[0]!)).toBeNull();
  const other = (await w.call(w.w2, "GET")).body as unknown as Listing;
  expect(channelPreview(other).allowed).toHaveLength(1);
});

test("planning and code rules show apart from the channel and a DM destination is refused", async () => {
  const w = await world();
  const one = await w.connect(w.w1);
  const planning = await w.call(w.w1, "POST", PATH, {
    connectionId: one.id,
    destination: "planning",
    operation: "sentry.get_issue",
    resource: "project-1",
    modelProvider: "runner",
  });
  const preview = (planning.body as unknown as Listing).preview;
  expect(preview.find((entry) => entry.destination === "planning")!.allowed).toHaveLength(1);
  expect(preview.find((entry) => entry.destination === "code")!.allowed).toEqual([]);
  expect(channelPreview(planning.body as unknown as Listing).allowed).toEqual([]);
  const dm = await w.call(w.w1, "POST", PATH, {
    connectionId: one.id,
    destination: "slack_dm",
    operation: "sentry.get_issue",
    resource: "project-1",
    modelProvider: "anthropic",
  });
  expect(dm.status).toBe(400);
  const extra = await w.call(w.w1, "POST", PATH, {
    connectionId: one.id,
    destination: "planning",
    operation: "sentry.get_issue",
    resource: "project-1",
    modelProvider: "runner",
    teamId: "T0OTHER",
  });
  expect(extra.status).toBe(400);
});

test("a member, a forged request or a disabled switch cannot reach access rules", async () => {
  const w = await world();
  const one = await w.connect(w.w1);
  const body = {
    connectionId: one.id,
    destination: "planning",
    operation: "sentry.get_issue",
    resource: "project-1",
    modelProvider: "runner",
  };
  for (const method of ["GET", "POST"])
    expect(
      (await w.call(w.w1, method, PATH, method === "GET" ? undefined : body, "member")).status,
    ).toBe(403);
  expect((await w.call(w.w1, "DELETE", `${PATH}/${ulid()}`, undefined, "member")).status).toBe(403);
  const forged = await handleConnectionAccessRequest(
    new Request(`${ORIGIN}${PATH}`, { method: "POST", body: JSON.stringify(body) }),
    {
      home: w.home,
      db: undefined as never,
      connections: undefined as never,
      grants: w.grants,
      slackModel: undefined as never,
      workspaceId: w.w1,
      csrfToken: "csrf",
      role: "admin",
    },
  );
  expect(forged?.status).toBe(403);
  expect(await w.grants.list(w.w1)).toEqual([]);
  await writeExperimentalSettings(w.home, { slackAgent: false });
  expect((await w.call(w.w1, "GET")).status).toBe(404);
  expect((await w.call(w.w1, "POST", PATH, body)).status).toBe(404);
});
