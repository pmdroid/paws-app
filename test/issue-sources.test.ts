import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  setWorkspacePluginSwitchSteps,
  mapIssueSourceIdSteps,
  spendIssueSourceBudgetSteps,
  type Db,
  type Q,
} from "../src/db";
import { type IssueIntake, type IssueStartRequest } from "../src/issue-intake";
import {
  handleIssueSourceRequest,
  ISSUE_SOURCES_PATH,
  type IssueSources,
} from "../src/issue-sources";
import {
  createFakeIssueSource,
  definePlugin,
  PLUGIN_API_VERSION,
  type FakeIssueSource,
  type IssueSource,
  type IssueSourceContext,
} from "../src/plugins";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSourceHost } from "./wire-sources";

const START = 1_700_000_000_000;
const NAME = "fake-source";
const CALLBACK = `https://paws.example.test${ISSUE_SOURCES_PATH}/${NAME}/callback`;

let store: { db: Db; close(): Promise<void> };
let clock: number;
let intakes: IssueIntake[];
const now = () => clock;

const secrets = {
  seal: (name: string, value: string) =>
    `sealed:${Buffer.from(JSON.stringify([name, value])).toString("base64")}`,
  open(name: string, text: string) {
    const [sealedFor, value] = JSON.parse(
      Buffer.from(text.slice("sealed:".length), "base64").toString(),
    ) as [string, string];
    if (sealedFor !== name) throw new Error("sealed for another name");
    return value;
  },
};

beforeEach(async () => {
  store = await tempStore();
  clock = START;
  intakes = [];
});

afterEach(async () => {
  for (const intake of intakes) await intake.stop();
  await store.close();
});

function memberSteps(workspaceId: string, userId: string, email: string, role = "member") {
  return function* (q: Q) {
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: userId,
        ...(email.endsWith("@users.noreply.github.com")
          ? { githubId: 123 }
          : { linearUserId: `linear-${userId}` }),
        name: userId,
        email,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId,
        userId,
        role,
        source: "manual",
        active: 1,
        checkedAt: START,
        revokedAt: null,
      }),
    );
  };
}

async function seedWorkspace(id = "workspace") {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id, linearOrganizationId: `org-${id}`, name: id, createdAt: 1 }),
  );
  await store.db.transaction(memberSteps(id, `admin-${id}`, `admin@${id}.test`, "admin"));
}

async function boot(sources: readonly IssueSource[]) {
  const starts: IssueStartRequest[] = [];
  const { intake, host } = await wireSourceHost(store.db, {
    issueSources: sources,
    handlers: {
      async start(request) {
        starts.push(request);
        return { kind: "started" };
      },
    },
    secrets,
    now,
  });
  intakes.push(intake);
  return { intake, host, starts };
}

async function connect(
  host: IssueSources,
  source: FakeIssueSource,
  workspaceId = "workspace",
  options: { code?: string; actor?: string } = {},
) {
  const userId = `admin-${workspaceId}`;
  const code = options.code ?? `code-${workspaceId}`;
  expect((await host.saveSettings(workspaceId, NAME, { site: "acme" })).ok).toBe(true);
  source.grants.set(code, {
    account: { id: `acct-${workspaceId}`, name: "Acme" },
    actor: { id: options.actor ?? `actor-${userId}` },
    webhookSecret: `secret-${workspaceId}`,
  });
  const started = await host.connect(workspaceId, NAME, { userId, callbackUrl: CALLBACK });
  if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
  const state = new URL(started.url).searchParams.get("state")!;
  const done = await host.callback(NAME, { query: { state, code }, callbackUrl: CALLBACK, userId });
  expect(done).toEqual({ ok: true, workspaceId, source: NAME });
  return { state, code };
}

function installRow(workspaceId = "workspace", source = NAME) {
  return store.db.run(function* (q) {
    const rows = yield* q.all(
      q.orm
        .select()
        .from(q.t.issueSourceInstall)
        .where(eq(q.t.issueSourceInstall.workspaceId, workspaceId)),
    );
    return rows.find((row) => row.source === source) ?? null;
  });
}

function stored() {
  return store.db.run(function* (q) {
    return {
      state: (yield* q.all(q.orm.select().from(q.t.issueSourceState))).length,
      ids: (yield* q.all(q.orm.select().from(q.t.issueSourceId))).length,
      budgets: (yield* q.all(q.orm.select().from(q.t.issueSourceBudget))).length,
      identities: (yield* q.all(q.orm.select().from(q.t.linkedIdentity))).length,
      events: (yield* q.all(q.orm.select().from(q.t.issueProviderEvent))).length,
    };
  });
}

function links() {
  return store.db.run(function* (q) {
    const rows = yield* q.all(q.orm.select().from(q.t.linkedIdentity));
    return rows
      .map((row) => `${row.externalId}=${row.userId}:${row.linkedBy}`)
      .sort((a, b) => a.localeCompare(b));
  });
}

function probeSource(name: string): { source: IssueSource; contexts: IssueSourceContext[] } {
  const inner = createFakeIssueSource({ now });
  const contexts: IssueSourceContext[] = [];
  const source: IssueSource = {
    definition: definePlugin({
      kind: "issue-provider",
      name,
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1",
      needs: [],
      configSchema: { type: "object", additionalProperties: false },
    }),
    label: name,
    async start(context) {
      contexts.push(context);
      return { kind: "connected", account: { id: `${name}-account`, name: null } };
    },
    callback: async () => {
      throw new Error("This source connects at once.");
    },
    disconnect: async () => {},
    provider: (context) => {
      contexts.push(context);
      return inner.provider(context);
    },
  };
  return { source, contexts };
}

describe("connecting a source", () => {
  test("a workspace sees every source, disconnected, with what its settings still need", async () => {
    await seedWorkspace();
    const { host } = await boot([createFakeIssueSource({ now })]);
    const [listing] = await host.list("workspace");
    expect(listing).toMatchObject({
      source: NAME,
      label: "Fake source",
      state: "disconnected",
      account: null,
      webhookPath: null,
      webhookUrl: null,
    });
    expect(listing!.settings.problem).toContain("site");
    expect(await installRow()).toBeNull();

    const refused = await host.connect("workspace", NAME, {
      userId: "admin-workspace",
      callbackUrl: CALLBACK,
    });
    expect(refused).toMatchObject({ ok: false, reason: "invalid_settings" });
    expect((await installRow())?.state).toBe("disconnected");
  });

  test("settings are checked against the schema, and a write-only one is kept and never listed", async () => {
    await seedWorkspace();
    const { host } = await boot([createFakeIssueSource({ now })]);
    expect(await host.saveSettings("workspace", NAME, { site: "" })).toMatchObject({
      ok: false,
      reason: "invalid_settings",
    });
    expect(await host.saveSettings("workspace", NAME, { site: "acme", extra: 1 })).toMatchObject({
      ok: false,
      reason: "invalid_settings",
    });
    expect(await host.saveSettings("workspace", NAME, ["acme"])).toMatchObject({
      ok: false,
      reason: "invalid_settings",
    });
    expect(await host.saveSettings("workspace", "nope", {})).toMatchObject({
      ok: false,
      reason: "unknown_source",
    });

    const saved = await host.saveSettings("workspace", NAME, { site: "acme", apiToken: "tok-1" });
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.listing.settings).toMatchObject({
      values: { site: "acme" },
      secretsSet: ["apiToken"],
      problem: null,
    });
    expect(JSON.stringify(await host.list("workspace"))).not.toContain("tok-1");

    await host.saveSettings("workspace", NAME, { site: "other" });
    expect((await installRow())?.config).toEqual({ site: "other", apiToken: "tok-1" });
  });

  test("a sign-in at the source connects once, with the state it was given", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { host, intake } = await boot([source]);
    await host.saveSettings("workspace", NAME, { site: "acme" });
    source.grants.set("good", {
      account: { id: "acct-1", name: "Acme" },
      actor: { id: "actor-admin" },
      webhookSecret: "s3cret",
    });

    const started = await host.connect("workspace", NAME, {
      userId: "admin-workspace",
      callbackUrl: CALLBACK,
    });
    if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
    const url = new URL(started.url);
    const state = url.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
    const row = await installRow();
    expect(row?.state).toBe("connecting");
    expect(JSON.stringify(row)).not.toContain(state);
    expect(intake.instances()).toEqual([]);

    const request = { callbackUrl: CALLBACK, userId: "admin-workspace" };
    expect(
      await host.callback(NAME, { ...request, query: { state: "forged", code: "good" } }),
    ).toMatchObject({ ok: false, reason: "expired" });
    expect(await host.callback(NAME, { ...request, query: { code: "good" } })).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(
      await host.callback(NAME, {
        callbackUrl: CALLBACK,
        userId: "someone-else",
        query: { state, code: "good" },
      }),
    ).toMatchObject({ ok: false, reason: "expired" });
    expect((await installRow())?.state).toBe("connecting");

    expect(await host.callback(NAME, { ...request, query: { state, code: "good" } })).toEqual({
      ok: true,
      workspaceId: "workspace",
      source: NAME,
    });
    const [listing] = await host.list("workspace");
    expect(listing).toMatchObject({
      state: "connected",
      account: { id: "acct-1", name: "Acme" },
      connectedAt: START,
      webhookPath: "/webhooks/issues/fake-source",
      webhookUrl: "https://paws.example.test/webhooks/issues/fake-source",
    });
    expect(intake.instances()).toEqual(["fake-source"]);
    expect(await links()).toEqual(["actor-admin=admin-workspace:connect"]);

    expect(await host.callback(NAME, { ...request, query: { state, code: "good" } })).toMatchObject(
      { ok: false, reason: "expired" },
    );
    expect(
      await host.connect("workspace", NAME, { userId: "admin-workspace", callbackUrl: CALLBACK }),
    ).toMatchObject({ ok: false, reason: "already_connected" });
  });

  test("a connect state expires", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { host } = await boot([source]);
    await host.saveSettings("workspace", NAME, { site: "acme" });
    source.grants.set("good", { account: { id: "a", name: null }, webhookSecret: "s" });
    const started = await host.connect("workspace", NAME, {
      userId: "admin-workspace",
      callbackUrl: CALLBACK,
    });
    if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
    const state = new URL(started.url).searchParams.get("state")!;
    clock += 10 * 60_000;
    expect(
      await host.callback(NAME, {
        query: { state, code: "good" },
        callbackUrl: CALLBACK,
        userId: "admin-workspace",
      }),
    ).toMatchObject({ ok: false, reason: "expired" });
    expect((await host.list("workspace"))[0]?.state).not.toBe("connected");
  });

  test("a sign-in the source refuses leaves the install disconnected and empty", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { host, intake } = await boot([source]);
    await host.saveSettings("workspace", NAME, { site: "acme" });
    const started = await host.connect("workspace", NAME, {
      userId: "admin-workspace",
      callbackUrl: CALLBACK,
    });
    if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
    const state = new URL(started.url).searchParams.get("state")!;
    const failed = await host.callback(NAME, {
      query: { state, code: "unknown" },
      callbackUrl: CALLBACK,
      userId: "admin-workspace",
    });
    expect(failed).toMatchObject({ ok: false, reason: "failed" });
    if (!failed.ok) expect(failed.message).toContain("did not accept the sign-in code");
    const row = await installRow();
    expect(row?.state).toBe("disconnected");
    expect(row?.config).toEqual({ site: "acme" });
    expect((await stored()).state).toBe(0);
    expect(intake.instances()).toEqual([]);
  });

  test("a source that needs no sign-in connects at once", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    source.direct = { account: { id: "acct-direct", name: null }, webhookSecret: "s3cret" };
    const { host, intake } = await boot([source]);
    await host.saveSettings("workspace", NAME, { site: "acme" });
    expect(await host.connect("workspace", NAME, { userId: null, callbackUrl: CALLBACK })).toEqual({
      ok: true,
      kind: "connected",
    });
    expect((await host.list("workspace"))[0]).toMatchObject({
      state: "connected",
      account: { id: "acct-direct", name: null },
    });
    expect(intake.instances()).toEqual(["fake-source"]);
    expect(await links()).toEqual([]);
  });

  test("two workspaces each get their own install, webhook address and storage", async () => {
    await seedWorkspace("workspace");
    await seedWorkspace("second");
    const source = createFakeIssueSource({ now });
    const { host, intake } = await boot([source]);
    await connect(host, source, "workspace");
    await connect(host, source, "second");
    const first = (await installRow("workspace"))!;
    const second = (await installRow("second"))!;
    expect(first.instance).toBe("fake-source");
    expect(second.instance).toMatch(/^fake-source-[0-9a-z]{8}$/);
    expect(intake.instances().sort()).toEqual([first.instance, second.instance].sort());
    expect((await host.list("second"))[0]?.webhookPath).toBe(`/webhooks/issues/${second.instance}`);
    // Security: Each install verifies with its own secret.
    expect(source.remote(first.instance).secret).toBe("secret-workspace");
    expect(source.remote(second.instance).secret).toBe("secret-second");
    expect((await host.health("second")).map((row) => row.workspaceId)).toEqual([
      "second",
      "second",
    ]);
    expect(await host.health()).toHaveLength(4);
  });

  test("more than one source can be connected in a workspace", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const other = probeSource("other-source");
    const { host, intake } = await boot([source, other.source]);
    await connect(host, source);
    expect(
      await host.connect("workspace", "other-source", { userId: null, callbackUrl: CALLBACK }),
    ).toEqual({ ok: true, kind: "connected" });
    expect((await host.list("workspace")).map((entry) => [entry.source, entry.state])).toEqual([
      ["fake-source", "connected"],
      ["other-source", "connected"],
    ]);
    expect(intake.instances().sort()).toEqual(["fake-source", "other-source"]);
  });
});

describe("a connected source", () => {
  test("its webhook address answers only while it is connected, and the plugin checks the signature", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { host, intake } = await boot([source]);
    const remote = source.remote("fake-source");
    remote.secret = "secret-workspace";
    remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    const event = remote.record({ externalId: "iss-1", event: "issue_changed" });
    expect(
      (await intake.handleWebhook("fake-source", remote.deliver([event]).request)).status,
    ).toBe(404);

    await connect(host, source);
    const accepted = await intake.handleWebhook("fake-source", remote.deliver([event]).request);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, events: 1, added: 1 });

    remote.secret = "not-the-stored-secret";
    const forged = await intake.handleWebhook("fake-source", remote.deliver([event]).request);
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ ok: false, reason: "bad_signature" });

    await host.disconnect("workspace", NAME);
    remote.secret = "secret-workspace";
    expect(
      (await intake.handleWebhook("fake-source", remote.deliver([event]).request)).status,
    ).toBe(404);
  });

  test("an invited member with the source's email starts work and stays linked; nobody else does", async () => {
    await seedWorkspace("workspace");
    await seedWorkspace("second");
    await store.db.transaction(memberSteps("workspace", "dev-1", "Dev@Example.test"));
    await store.db.transaction(memberSteps("second", "outsider-1", "outsider@example.test"));
    const source = createFakeIssueSource({ now });
    const { host, intake, starts } = await boot([source]);
    await connect(host, source);
    const remote = source.remote("fake-source");
    remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    remote.users.set("actor-dev", { id: "actor-dev", name: "Dev", email: "dev@example.TEST" });
    remote.users.set("actor-out", { id: "actor-out", name: "Out", email: "outsider@example.test" });
    remote.users.set("actor-x", { id: "actor-x", name: "X", email: null });

    const send = async (actorId: string) => {
      clock += 1000;
      const event = remote.record({ externalId: "iss-1", event: "start_requested", actorId });
      const response = await intake.handleWebhook("fake-source", remote.deliver([event]).request);
      expect(response.status).toBe(200);
      await intake.drain();
    };
    await send("actor-out");
    await send("actor-x");
    expect(starts).toEqual([]);

    await send("actor-dev");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.owner).toEqual({ workspaceId: "workspace", userId: "dev-1" });
    expect(await links()).toEqual([
      "actor-admin-workspace=admin-workspace:connect",
      "actor-dev=dev-1:email",
    ]);

    // Why: Linked, so the source no longer has to share the email.
    remote.users.set("actor-dev", { id: "actor-dev", name: "Dev", email: null });
    await send("actor-dev");
    expect(starts).toHaveLength(2);
    // Invariant: The person who connected the source is linked without any email.
    remote.users.set("actor-admin-workspace", {
      id: "actor-admin-workspace",
      name: "Admin",
      email: null,
    });
    await send("actor-admin-workspace");
    expect(starts).toHaveLength(3);
    expect(starts[2]!.owner).toEqual({ workspaceId: "workspace", userId: "admin-workspace" });

    await store.db.run(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.workspaceMember)
          .set({ active: 0, revokedAt: clock })
          .where(eq(q.t.workspaceMember.userId, "dev-1")),
      );
    });
    await send("actor-dev");
    expect(starts).toHaveLength(3);
  });

  test("health rows exist only while it is connected", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const { host } = await boot([source]);
    expect(await host.health()).toEqual([]);
    await host.saveSettings("workspace", NAME, { site: "acme" });
    expect(await host.health()).toEqual([]);

    await connect(host, source);
    expect(await host.health("workspace")).toEqual([
      {
        workspaceId: "workspace",
        source: NAME,
        id: "fake-source.connection",
        label: "Fake source connection",
        ok: true,
        detail: null,
        fix: null,
      },
      {
        workspaceId: "workspace",
        source: NAME,
        id: "fake-source.webhook-secret",
        label: "Fake source webhook secret",
        ok: true,
        detail: null,
        fix: null,
      },
    ]);
    expect(await host.health("another-workspace")).toEqual([]);
    source.remote("fake-source").connected = { connected: false, reason: "token revoked" };
    expect((await host.health())[0]).toMatchObject({ ok: false, detail: "token revoked" });

    await host.disconnect("workspace", NAME);
    expect(await host.health()).toEqual([]);
  });

  test("the catch-up position and the signing secret survive a restart", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const first = await boot([source]);
    await connect(first.host, source);
    const remote = source.remote("fake-source");
    remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    remote.record({ externalId: "iss-1", event: "issue_changed" });
    expect(await first.intake.pollOnce("fake-source")).toBe(1);
    expect(source.polls).toEqual([{ instance: "fake-source", cursor: null }]);
    await first.intake.stop();
    await first.host.stop();

    const again = createFakeIssueSource({ remotes: source.remotes, now });
    const second = await boot([again]);
    expect(second.intake.instances()).toEqual([]);
    await second.host.start();
    expect(second.intake.instances()).toEqual(["fake-source"]);
    expect((await second.host.list("workspace"))[0]?.state).toBe("connected");

    clock += 1000;
    const later = remote.record({ externalId: "iss-1", event: "issue_changed" });
    expect(await second.intake.pollOnce("fake-source")).toBe(1);
    expect(again.polls).toEqual([{ instance: "fake-source", cursor: "1:0:0" }]);
    expect(await second.intake.pollOnce("fake-source")).toBe(0);
    expect(again.polls.at(-1)).toEqual({ instance: "fake-source", cursor: "2:0:0" });

    const response = await second.intake.handleWebhook(
      "fake-source",
      remote.deliver([later]).request,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, events: 1, added: 0 });
    expect((await second.host.health()).every((row) => row.ok)).toBe(true);
  });

  test("an install whose plugin is gone is skipped at startup", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    const first = await boot([source]);
    await connect(first.host, source);
    await first.host.stop();
    const other = {
      ...createFakeIssueSource({ now }),
      definition: { ...source.definition, name: "other-source" },
    };
    const second = await boot([other]);
    await second.host.start();
    expect(second.intake.instances()).toEqual([]);
    expect((await second.host.list("workspace")).map((entry) => entry.source)).toEqual([
      "other-source",
    ]);
    expect(await second.host.health("workspace")).toMatchObject([
      { source: NAME, ok: false, detail: expect.stringContaining("isn't running") },
    ]);
    expect(await second.host.health("another-workspace")).toEqual([]);
  });

  test("disconnecting tells the source, empties what the install stored and keeps the settings", async () => {
    await seedWorkspace();
    await store.db.transaction(memberSteps("workspace", "dev-1", "dev@example.test"));
    const source = createFakeIssueSource({ now });
    const { host, intake } = await boot([source]);
    await connect(host, source);
    const remote = source.remote("fake-source");
    remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
    remote.record({ externalId: "iss-1", event: "issue_changed" });
    expect(await intake.pollOnce("fake-source")).toBe(1);
    await intake.drain();
    const { id } = (await installRow())!;
    await store.db.transaction((q) =>
      mapIssueSourceIdSteps(q, id, {
        kind: "comment",
        externalId: "ext-1",
        localId: "local-1",
        now: clock,
      }),
    );
    await store.db.transaction((q) =>
      spendIssueSourceBudgetSteps(q, id, {
        name: "api",
        limit: 5,
        windowMs: 60_000,
        cost: 1,
        now: clock,
      }),
    );
    const before = await stored();
    expect(before.state).toBeGreaterThan(0);
    expect(before).toMatchObject({ ids: 1, budgets: 1, identities: 1, events: 1 });

    expect(await host.disconnect("workspace", NAME)).toEqual({ ok: true });
    expect(source.disconnected).toEqual(["fake-source"]);
    expect(intake.instances()).toEqual([]);
    expect(await stored()).toEqual({ state: 0, ids: 0, budgets: 0, identities: 0, events: 0 });
    const row = await installRow();
    expect(row).toMatchObject({
      state: "disconnected",
      instance: "fake-source",
      config: { site: "acme" },
      accountId: null,
      connectedAt: null,
    });
    expect((await host.list("workspace"))[0]).toMatchObject({
      state: "disconnected",
      account: null,
      webhookPath: "/webhooks/issues/fake-source",
    });
    expect(await host.disconnect("workspace", NAME)).toEqual({ ok: true });
    expect(source.disconnected).toEqual(["fake-source"]);

    await connect(host, source, "workspace", { code: "again" });
    await intake.pollOnce("fake-source");
    expect(source.polls.at(-1)).toEqual({ instance: "fake-source", cursor: null });
  });

  test("a source that can't be told still disconnects", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    source.disconnect = async () => {
      throw new Error("The source is down.");
    };
    const { host } = await boot([source]);
    await connect(host, source);
    expect(await host.disconnect("workspace", NAME)).toEqual({ ok: true });
    expect((await installRow())?.state).toBe("disconnected");
  });
});

describe("an install's storage area", () => {
  async function connected(name = "probe-source", workspaceId = "workspace") {
    const probe = probeSource(name);
    const { host } = await boot([probe.source]);
    expect(await host.connect(workspaceId, name, { userId: null, callbackUrl: CALLBACK })).toEqual({
      ok: true,
      kind: "connected",
    });
    return { host, context: probe.contexts.at(-1)!, name };
  }

  test("keeps cursors, values, secrets and id mappings", async () => {
    await seedWorkspace();
    const { context } = await connected();
    const { state } = context;
    expect(context.install).toMatchObject({
      workspaceId: "workspace",
      instance: "probe-source",
      webhookUrl: "https://paws.example.test/webhooks/issues/probe-source",
    });

    expect(await state.cursor("comments")).toBeNull();
    await state.setCursor("comments", "page-7");
    expect(await state.cursor("comments")).toBe("page-7");
    await state.setCursor("comments", null);
    expect(await state.cursor("comments")).toBeNull();

    expect(await state.get("labels")).toBeNull();
    await state.set("labels", { paws: ["l-1"], nested: { n: 1, none: null } });
    expect(await state.get("labels")).toEqual({ paws: ["l-1"], nested: { n: 1, none: null } });
    await state.set("labels", false);
    expect(await state.get("labels")).toBe(false);
    await state.delete("labels");
    expect(await state.get("labels")).toBeNull();
    await state.setCursor("same", "cursor");
    await state.set("same", "value");
    expect(await state.cursor("same")).toBe("cursor");
    expect(await state.get("same")).toBe("value");

    expect(await state.secret("token")).toBeNull();
    await state.setSecret("token", "tok-plain");
    expect(await state.secret("token")).toBe("tok-plain");
    const rows = await store.db.run(function* (q) {
      return yield* q.all(q.orm.select().from(q.t.issueSourceState));
    });
    expect(JSON.stringify(rows)).not.toContain("tok-plain");
    expect(await state.get("token")).toBeNull();
    await state.setSecret("token", null);
    expect(await state.secret("token")).toBeNull();

    await state.mapId("comment", "ext-1", "local-1");
    await state.mapId("comment", "ext-2", "local-2");
    await state.mapId("label", "ext-1", "label-1");
    expect(await state.localId("comment", "ext-1")).toBe("local-1");
    expect(await state.localId("label", "ext-1")).toBe("label-1");
    expect(await state.externalId("comment", "local-2")).toBe("ext-2");
    expect(await state.localId("comment", "missing")).toBeNull();
    expect(await state.externalId("comment", "missing")).toBeNull();
    await state.mapId("comment", "ext-1", "local-9");
    expect(await state.localId("comment", "ext-1")).toBe("local-9");

    await expect(state.set("", 1)).rejects.toThrow("1 to 200 characters");
    await expect(state.set("big", "x".repeat(300_000))).rejects.toThrow("at most");
  });

  test("a request budget is spent per window and refuses when it is used up", async () => {
    await seedWorkspace();
    const { context } = await connected();
    const budget = { limit: 3, windowMs: 60_000 };
    expect(await context.state.spend("api", budget)).toEqual({ ok: true, remaining: 2 });
    expect(await context.state.spend("api", { ...budget, cost: 2 })).toEqual({
      ok: true,
      remaining: 0,
    });
    expect(await context.state.spend("api", budget)).toEqual({
      ok: false,
      retryAtMs: START + 60_000,
    });
    expect(await context.state.spend("search", budget)).toEqual({ ok: true, remaining: 2 });
    clock += 60_000;
    expect(await context.state.spend("api", budget)).toEqual({ ok: true, remaining: 2 });
    // Invariant: More than a whole window can never be had.
    expect(await context.state.spend("api", { ...budget, cost: 4 })).toEqual({
      ok: false,
      retryAtMs: clock + 60_000,
    });
    await expect(context.state.spend("api", { limit: 0, windowMs: 1 })).rejects.toThrow(
      "at least 1",
    );
  });

  test("is not shared between installs and takes no writes once disconnected", async () => {
    await seedWorkspace("workspace");
    await seedWorkspace("second");
    const probe = probeSource("probe-source");
    const { host } = await boot([probe.source]);
    await host.connect("workspace", "probe-source", { userId: null, callbackUrl: CALLBACK });
    const first = probe.contexts.at(-1)!;
    await host.connect("second", "probe-source", { userId: null, callbackUrl: CALLBACK });
    const second = probe.contexts.at(-1)!;
    expect(second.install.id).not.toBe(first.install.id);

    await first.state.set("key", "first");
    await first.state.setSecret("token", "first-token");
    await first.state.mapId("comment", "ext-1", "local-1");
    await first.state.spend("api", { limit: 1, windowMs: 60_000 });
    expect(await second.state.get("key")).toBeNull();
    expect(await second.state.secret("token")).toBeNull();
    expect(await second.state.localId("comment", "ext-1")).toBeNull();
    expect(await second.state.spend("api", { limit: 1, windowMs: 60_000 })).toMatchObject({
      ok: true,
    });

    await host.disconnect("workspace", "probe-source");
    await first.state.set("key", "late");
    await first.state.setCursor("late", "1");
    await first.state.setSecret("token", "late");
    expect(await first.state.get("key")).toBeNull();
    expect(await first.state.cursor("late")).toBeNull();
    expect(await first.state.secret("token")).toBeNull();
    await second.state.set("key", "second");
    expect(await second.state.get("key")).toBe("second");
  });

  test("a plugin links a source account to a member of its own workspace only", async () => {
    await seedWorkspace("workspace");
    await seedWorkspace("second");
    await store.db.transaction(memberSteps("workspace", "dev-1", "dev@example.test"));
    const { context } = await connected();
    expect(await context.identities.member("acct-dev")).toBeNull();
    await context.identities.link("acct-dev", "dev-1");
    expect(await context.identities.member("acct-dev")).toEqual({ userId: "dev-1" });
    expect(await links()).toEqual(["acct-dev=dev-1:plugin"]);
    await expect(context.identities.link("acct-admin", "admin-second")).rejects.toThrow(
      "active member",
    );
    // Invariant: A linked account stays with its member until that member leaves.
    await expect(context.identities.link("acct-dev", "admin-workspace")).rejects.toThrow(
      "another member",
    );
    expect(await links()).toEqual(["acct-dev=dev-1:plugin"]);
    await seed(store.db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0, revokedAt: 2 })
        .where(eq(q.t.workspaceMember.userId, "dev-1")),
    );
    await context.identities.link("acct-dev", "admin-workspace");
    expect(await links()).toEqual(["acct-dev=admin-workspace:plugin"]);
    await context.identities.unlink("acct-dev");
    expect(await context.identities.member("acct-dev")).toBeNull();
  });
});

describe("the source plugin routes", () => {
  function routes(host: IssueSources, userId: string | null = "admin-workspace") {
    const audit: string[] = [];
    const call = (method: string, path: string, body?: unknown, csrf: string | null = "csrf") =>
      handleIssueSourceRequest(
        new Request(`https://paws.example.test${path}`, {
          method,
          headers: {
            ...(csrf === null ? {} : { "x-paws-csrf": csrf }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        {
          sources: host,
          memberOnly: userId === "dev",
          workspaceId: "workspace",
          userId,
          csrfToken: "csrf",
          origin: "https://paws.example.test",
          integrationsPath: "/dashboard/workspace/integrations",
          audit: async (action) => {
            audit.push(action);
          },
        },
      );
    return { call, audit };
  }

  test("a member's single-use tracker sign-in authorizes work until unlinked", async () => {
    await seedWorkspace();
    await store.db.transaction(memberSteps("workspace", "dev", "123+dev@users.noreply.github.com"));
    const source = createFakeIssueSource({ now });
    const { host, intake, starts } = await boot([source]);
    await connect(host, source);
    const { call } = routes(host, "dev");
    const path = ISSUE_SOURCES_PATH + "/" + NAME;
    expect((await call("GET", ISSUE_SOURCES_PATH))?.status).toBe(403);
    expect(await host.identities("workspace", "dev")).toEqual([]);
    Object.assign(source, {
      identify: {
        start: async (_: unknown, { state }: { state: string }) => ({
          kind: "redirect",
          url: "https://fake.test/?state=" + state,
        }),
        callback: async () => "tracker-dev",
      },
    });
    await host.start();
    const begin = async (request = call) => {
      const response = await request("POST", path + "/link");
      const { redirect } = (await response!.json()) as { redirect: string };
      return path + "/callback" + new URL(redirect).search;
    };
    const finish = async (url: string, request = call) =>
      (await request("GET", url))?.headers.get("Location");
    const other = routes(host).call;
    expect((await call("POST", path + "/link", undefined, null))?.status).toBe(403);
    const expired = await begin();
    clock += 600000;
    expect(await finish(expired)).toContain("failed");
    const aborted = await begin();
    expect(await finish(aborted + "&error=access_denied")).toContain("failed");
    expect(await finish(aborted)).toContain("failed");
    const state = await begin();
    expect(await finish(state, other)).toContain("failed");
    const raced = await Promise.all([finish(state), finish(state)]);
    expect(raced.filter((url) => url?.includes("linked"))).toHaveLength(1);
    expect(await finish(state)).toContain("failed");
    expect(await finish(await begin(other), other)).toContain("failed");
    const remote = source.remote(NAME);
    remote.addIssue({ externalId: "iss", key: "FAKE-1", title: "Work" });
    remote.users.set("tracker-dev", { id: "tracker-dev", name: "Dev", email: null });
    async function send() {
      clock += 1000;
      const event = remote.record({
        externalId: "iss",
        event: "start_requested",
        actorId: "tracker-dev",
      });
      await intake.handleWebhook(NAME, remote.deliver([event]).request);
      await intake.drain();
    }
    await send();
    expect(starts[0]?.owner.userId).toBe("dev");
    expect((await call("POST", path + "/unlink"))?.status).toBe(200);
    remote.users.set("tracker-dev", {
      id: "tracker-dev",
      name: "Dev",
      email: "123+dev@users.noreply.github.com",
    });
    await send();
    expect(starts).toHaveLength(1);
    expect(remote.sessionLinks.at(-1)?.title).toContain("Settings");
    expect(await links()).toEqual(["actor-admin-workspace=admin-workspace:connect"]);
  });

  test("list, save settings, connect through the source and disconnect", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    source.grants.set("good", { account: { id: "acct-1", name: "Acme" }, webhookSecret: "s" });
    const { host } = await boot([source]);
    const { call, audit } = routes(host);

    expect(await call("GET", "/api/settings/other")).toBeNull();
    const listed = await call("GET", ISSUE_SOURCES_PATH);
    expect(listed?.status).toBe(200);
    expect(((await listed!.json()) as { sources: { source: string }[] }).sources).toHaveLength(1);
    expect((await call("POST", ISSUE_SOURCES_PATH))?.status).toBe(405);
    expect((await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/nope`))?.status).toBe(404);

    const settings = `${ISSUE_SOURCES_PATH}/${NAME}/settings`;
    expect((await call("PUT", settings, { config: { site: "acme" } }, null))?.status).toBe(403);
    expect((await call("POST", settings, { config: { site: "acme" } }))?.status).toBe(405);
    const invalid = await call("PUT", settings, { config: { site: 5 } });
    expect(invalid?.status).toBe(400);
    expect(await invalid!.json()).toMatchObject({ reason: "invalid_settings" });
    expect((await call("PUT", settings, { config: { site: "acme" } }))?.status).toBe(200);

    expect((await call("POST", `${ISSUE_SOURCES_PATH}/nope/connect`))?.status).toBe(404);
    expect(
      (await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/connect`, undefined, "bad"))?.status,
    ).toBe(403);
    const started = await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/connect`);
    expect(started?.status).toBe(200);
    const { redirect } = (await started!.json()) as { redirect: string };
    const sent = new URL(redirect);
    expect(sent.searchParams.get("redirect_uri")).toBe(CALLBACK);
    const state = sent.searchParams.get("state")!;

    const wrong = await call(
      "GET",
      `${ISSUE_SOURCES_PATH}/${NAME}/callback?state=forged&code=good`,
    );
    expect(wrong?.status).toBe(303);
    expect(wrong!.headers.get("location")).toBe(
      `/dashboard/workspace/integrations?source=${NAME}&connect=expired`,
    );
    const back = await call(
      "GET",
      `${ISSUE_SOURCES_PATH}/${NAME}/callback?state=${encodeURIComponent(state)}&code=good`,
    );
    expect(back?.status).toBe(303);
    expect(back!.headers.get("location")).toBe(
      `/dashboard/workspace/integrations?source=${NAME}&connect=connected`,
    );
    expect((await host.list("workspace"))[0]?.state).toBe("connected");
    expect((await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/connect`))?.status).toBe(409);

    const gone = await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/disconnect`);
    expect(gone?.status).toBe(200);
    expect(((await gone!.json()) as { sources: { state: string }[] }).sources[0]?.state).toBe(
      "disconnected",
    );
    expect(audit).toEqual([
      "issue_source.settings",
      "issue_source.connect",
      "issue_source.disconnect",
    ]);
  });

  test("a source that connects at once answers with the new list", async () => {
    await seedWorkspace();
    const source = createFakeIssueSource({ now });
    source.direct = { account: { id: "acct-1", name: null }, webhookSecret: "s" };
    const { host } = await boot([source]);
    const { call } = routes(host, null);
    await call("PUT", `${ISSUE_SOURCES_PATH}/${NAME}/settings`, { config: { site: "acme" } });
    const connected = await call("POST", `${ISSUE_SOURCES_PATH}/${NAME}/connect`);
    expect(connected?.status).toBe(200);
    expect(await connected!.json()).toMatchObject({
      connected: true,
      sources: [{ source: NAME, state: "connected" }],
    });
  });
});

test("workspace switches fence source connection and preserve other workspaces", async () => {
  await seedWorkspace();
  await seedWorkspace("second");
  const source = createFakeIssueSource({ now });
  const { host } = await boot([source]);
  const actor = { workspaceId: "workspace", userId: "admin-workspace" };
  const id = "issue-provider:" + NAME;
  const toggle = (enabled: boolean, expectedRevision: number) =>
    store.db.transaction((q) =>
      setWorkspacePluginSwitchSteps(q, actor, { id, enabled, expectedRevision }, START),
    );
  expect(await toggle(false, 0)).toMatchObject({ status: 200, revision: 1 });
  expect(await host.list("workspace")).toEqual([]);
  expect(await host.list("second")).toHaveLength(1);
  expect(
    await host.connect("workspace", NAME, {
      userId: actor.userId,
      callbackUrl: CALLBACK,
    }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("off for this workspace") });
  expect(await installRow()).toBeNull();
  expect(await toggle(true, 0)).toMatchObject({ status: 409 });
  expect(await toggle(true, 1)).toMatchObject({ status: 200, revision: 2 });
  await connect(host, source);
  expect(await toggle(false, 2)).toMatchObject({
    status: 409,
    error: expect.stringContaining("Disconnect"),
  });
  expect(await host.list("workspace")).toHaveLength(1);
});

test("a concurrent source connect and switch cannot both win", async () => {
  await seedWorkspace();
  const source = createFakeIssueSource({ now });
  const { host } = await boot([source]);
  const actor = { workspaceId: "workspace", userId: "admin-workspace" };
  await host.saveSettings("workspace", NAME, { site: "acme" });
  const [connection, switched] = await Promise.all([
    host.connect("workspace", NAME, { userId: actor.userId, callbackUrl: CALLBACK }),
    store.db.transaction((q) =>
      setWorkspacePluginSwitchSteps(
        q,
        actor,
        { id: "issue-provider:" + NAME, enabled: false, expectedRevision: 0 },
        START,
      ),
    ),
  ]);
  expect(Number(connection.ok) + Number(switched.status === 200)).toBe(1);
  if (switched.status === 200) {
    expect(await host.list("workspace")).toEqual([]);
    expect((await installRow())?.state).toBe("disconnected");
  } else {
    expect("error" in switched && switched.error).toContain("Disconnect");
    expect((await installRow())?.state).toBe("connecting");
  }
});
