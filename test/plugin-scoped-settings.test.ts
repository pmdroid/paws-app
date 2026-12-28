import { expect, test } from "bun:test";
import {
  changeWorkspaceRevocation,
  putWorkspaceUser,
  replaceWorkspaceRepositories,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { pluginSettings } from "../src/loop";
import { readScopedPluginSettingsSteps } from "../src/plugin-settings";
import { createFakeSettingsPlugin } from "../src/plugins";
import { pluginButtonsOf } from "../src/settings";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const id = "event-source:sample";
const workspaceId = "workspace";
const LINES = ["MIIBVQIBADANBgkqhkiG9w0BAQ", "EFAASCAT8wggE7AgEAAkEAq7BF"];
const PEM = `-----BEGIN PRIVATE KEY-----\n${LINES.join("\n")}\n-----END PRIVATE KEY-----\n`;

type Who = "admin" | "member" | "other";
type Named = { id: string; [part: string]: unknown };
type Part = { schema: { properties: object }; defaults: object; revision: number; values: object };
type Status = { connected?: boolean; facts: { name: string; text: string }[] } | null;
type Entry = Pick<Part, "schema" | "revision"> & {
  id: string;
  workspace: object;
  bindings: Named[];
  actions: Named[];
  presets: (Named & { values: object })[];
  links: object[];
  copy: object[];
  status?: Status;
  member: Part & { status: Status; actions: Named[] };
  repository: Part & { rows: object[] };
};
type Answer = Record<string, unknown>;

async function addMember(db: Db, userId: string) {
  await putWorkspaceUser(db, {
    id: userId,
    linearUserId: userId,
    name: "Other",
    email: `${userId}@x.test`,
  });
  await syncWorkspaceMember(db, {
    workspaceId,
    userId,
    role: "member",
    active: true,
    teamIds: ["other-team"],
    now: Date.now(),
  });
  const { token, session } = await issueWorkspaceSession(db, {
    workspaceId,
    userId,
    now: Date.now(),
  });
  return { cookie: `${WORKSPACE_COOKIE}=${token}`, csrf: session.csrfToken };
}

async function fixture(actionTimeoutMs?: number) {
  const fake = createFakeSettingsPlugin();
  const installations = [{ definition: fake.definition }];
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins: (db) => ({
      installations,
      forWorkspace: (workspace) => pluginSettings(db, async () => workspace, { installations }),
      actions: pluginButtonsOf([fake]),
      addresses: async (workspace) => ({
        "webhook-url": `https://paws.example/webhooks/events/${workspace}/sample`,
      }),
      actionTimeoutMs,
    }),
  });
  await replaceWorkspaceRepositories(site.db, {
    workspaceId,
    actorId: "admin",
    repositories: [
      { repository: "acme/web", teamId: "team" },
      { repository: "acme/api", teamId: "other-team" },
    ],
    now: Date.now(),
  });
  const people = {
    admin: { cookie: site.adminCookie, csrf: site.adminCsrfToken },
    member: { cookie: site.cookie, csrf: site.csrfToken },
    other: await addMember(site.db, "other"),
  };
  // Why: Every answer is kept, so a test can look for a secret in all of them.
  const answers: string[] = [];
  async function call(who: Who, method: string, path = "", body?: unknown, csrf?: string) {
    const response = await fetch(`${site.origin}/api/settings/plugins${path}`, {
      method,
      headers: {
        cookie: people[who].cookie,
        origin: site.origin,
        "x-paws-csrf": csrf ?? people[who].csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) as Answer };
  }
  return {
    ...site,
    fake,
    lines,
    answers,
    call,
    async entry(who: Who): Promise<Entry> {
      const { body } = await call(who, "GET");
      return (body.entries as Entry[]).find((entry) => entry.id === id)!;
    },
    press: (who: Who, action: string, more: object = {}) =>
      call(who, "POST", "/actions", { pluginId: id, action, ...more }),
    put: (who: Who, expectedRevision: number, values: object, more: object = {}) =>
      call(who, "PUT", "/values", { pluginId: id, expectedRevision, values, ...more }),
    save: (expectedRevision: number, values: object) =>
      call("admin", "PUT", "", { id, expectedRevision, values }),
    async [Symbol.asyncDispose]() {
      restore();
      await site.close();
    },
  };
}
const ids = (list: { id: string }[]) => list.map((entry) => entry.id);
const labels = (part: Pick<Part, "schema">) => Object.keys(part.schema.properties);

test("a plugin that uses every part shows them to an admin, and a member gets only their own", async () => {
  await using site = await fixture();
  const admin = await site.entry("admin");
  expect(labels(admin)).toEqual(["interval", "region", "team", "language", "label"]);
  expect(admin.bindings).toEqual([
    { id: "access", label: "Access key", version: 0 },
    { id: "signing", label: "Signing key", input: "text", version: 0 },
    { id: "account", label: "Account file", input: "file", version: 0 },
  ]);
  expect(admin.actions).toEqual([
    { id: "test", label: "Test connection", kind: "check" },
    { id: "connect", label: "Connect", kind: "connect" },
    { id: "refresh", label: "Refresh", kind: "run" },
  ]);
  expect(admin.presets).toEqual([
    { id: "us", label: "Sample US", values: { region: "us", team: "core", language: "en" } },
  ]);
  expect(admin.links).toEqual([
    { label: "Open Sample", url: "https://app.sample.example/settings" },
  ]);
  expect(admin.copy).toEqual([
    {
      id: "webhook-url",
      label: "Webhook address",
      value: "https://paws.example/webhooks/events/workspace/sample",
    },
    { id: "callback-url", label: "Callback address", value: null },
  ]);
  expect(admin.status).toEqual({ connected: false, facts: [{ name: "Workspace", text: "None" }] });
  expect(labels(admin.repository)).toEqual(["label", "branch"]);
  expect(admin.repository.rows).toEqual([
    { repository: "acme/api", revision: 0, values: {} },
    { repository: "acme/web", revision: 0, values: {} },
  ]);

  const member = await site.entry("member");
  expect(member).toMatchObject({ canEdit: false, copy: [], presets: admin.presets });
  expect(member).not.toHaveProperty("status");
  expect(ids(member.actions)).toEqual(["refresh"]);
  expect(member.repository.rows).toEqual([{ repository: "acme/web", revision: 0, values: {} }]);
  for (const { member: own } of [admin, member]) {
    expect(labels(own)).toEqual(["language", "nickname"]);
    expect(own).toMatchObject({
      defaults: { language: "en" },
      revision: 0,
      values: {},
      status: { connected: false, facts: [] },
      actions: [{ id: "link", label: "Link", kind: "connect" }],
    });
  }
});

test("a default of the workspace counts until a person or repository has a value", async () => {
  await using site = await fixture();
  expect((await site.save(0, { region: "eu", language: "de", label: "ready" })).status).toBe(200);
  const before = await site.entry("member");
  expect(before.member).toMatchObject({ defaults: { language: "de" }, values: {} });
  expect(before.repository).toMatchObject({ defaults: { label: "ready" } });
  expect((await site.save(1, { nickname: "Ada" })).status).toBe(400);

  const own = await site.put("member", 0, { language: "en", nickname: "" });
  expect(own.body).toEqual({ saved: true, revision: 1, values: { language: "en" } });
  const repository = await site.put("admin", 0, { branch: "next" }, { repository: "acme/web" });
  expect(repository.body).toEqual({ saved: true, revision: 1, values: { branch: "next" } });
  const effective = (scope: "member" | "repository", holder: string) =>
    site.db.run((q) =>
      readScopedPluginSettingsSteps(q, { definition: site.fake.definition, workspaceId, scope }, [
        holder,
      ]),
    );
  expect((await effective("member", "member"))?.rows[0]?.effective).toEqual({ language: "en" });
  expect((await effective("member", "other"))?.rows[0]?.effective).toEqual({ language: "de" });
  expect((await effective("repository", "acme/web"))?.rows[0]?.effective).toEqual({
    label: "ready",
    branch: "next",
  });
});

test("a member can't read or change another member's values or do what needs an admin", async () => {
  await using site = await fixture();
  expect((await site.put("member", 0, { nickname: "Ada" })).status).toBe(200);
  for (const who of ["admin", "other"] as const) {
    const entry = await site.entry(who);
    expect(entry.member).toMatchObject({ revision: 0, values: {} });
    expect(JSON.stringify(entry)).not.toContain("Ada");
  }
  // Security: The person comes from the session, so a body that names one is refused.
  for (const more of [{ memberId: "member" }, { userId: "member" }, { member: "member" }])
    expect((await site.put("other", 1, { nickname: "Eve" }, more)).status).toBe(400);
  expect((await site.put("other", 0, { nickname: "Eve" })).status).toBe(200);
  expect((await site.entry("member")).member.values).toEqual({ nickname: "Ada" });

  const repository = { repository: "acme/web" };
  expect((await site.put("member", 0, { branch: "next" }, repository)).status).toBe(403);
  expect((await site.put("admin", 0, { branch: "x" }, { repository: "other/app" })).status).toBe(
    403,
  );
  for (const action of ["test", "connect", "disconnect"])
    expect((await site.press("member", action)).status).toBe(403);
  expect((await site.press("member", "refresh", { values: { region: "us" } })).status).toBe(403);
  expect((await site.press("member", "refresh", { secrets: { access: "x" } })).status).toBe(403);
  expect((await site.press("member", "link", { secrets: { access: "x" } })).status).toBe(400);
  expect((await site.press("member", "link", { memberId: "admin" })).status).toBe(400);
  const save = { id, expectedRevision: 0, values: { region: "us" } };
  expect((await site.call("member", "PUT", "", save)).status).toBe(403);
  expect(site.fake.pressed).toEqual([]);

  for (const [path, body] of [
    ["/actions", { pluginId: id, action: "link" }],
    ["/values", { pluginId: id, expectedRevision: 1, values: {} }],
  ] as const) {
    const method = path === "/actions" ? "POST" : "PUT";
    expect((await site.call("member", method, path, body, "wrong")).status).toBe(403);
    expect((await site.call("member", "GET", path)).status).toBe(405);
  }
  expect((await site.press("member", "refresh")).status).toBe(200);
  expect((await site.press("member", "link")).status).toBe(200);
  const [refresh, link] = site.fake.pressed.map(({ context }) => context);
  expect(refresh).not.toHaveProperty("memberId");
  expect(link).toMatchObject({ memberId: "member", values: { nickname: "Ada", region: "eu" } });
  expect((await site.entry("member")).member.actions).toMatchObject([{ id: "unlink" }]);
  expect((await site.entry("other")).member.actions).toMatchObject([{ id: "link" }]);
});

test("only fields of their own scope are saved, and they have to fit", async () => {
  await using site = await fixture();
  for (const values of [{ region: "us" }, { branch: "next" }, { unknown: 1 }])
    expect((await site.put("member", 0, values)).status).toBe(400);
  const wrong = await site.put("member", 0, { language: "fr" });
  expect(wrong).toEqual({ status: 400, body: { error: 'Check "Language" and try again.' } });
  const key = await site.put("member", 0, { nickname: "sk-private-marker" });
  expect(key.status).toBe(400);
  expect(JSON.stringify(key.body)).not.toContain("private-marker");
  const repository = { repository: "acme/web" };
  expect((await site.put("admin", 0, { nickname: "Ada" }, repository)).status).toBe(400);
  expect((await site.entry("member")).member).toMatchObject({ revision: 0, values: {} });
});

test("a preset and a press save nothing, and a press gets the form as it is", async () => {
  await using site = await fixture();
  const before = await site.entry("admin");
  const values = { ...before.workspace, ...before.presets[0]!.values };
  expect((await site.press("admin", "test", { values })).body).toEqual({
    result: { kind: "status", state: "working", facts: [{ name: "Region", text: "Reached" }] },
  });
  expect(site.fake.pressed[0]?.context.values).toMatchObject({ region: "us", team: "core" });
  expect(await site.entry("admin")).toEqual(before);
  expect((await site.press("admin", "test", { values: { region: "mars" } })).body).toEqual({
    error: 'Check "Region" and try again.',
  });
  expect(site.fake.pressed).toHaveLength(1);
  expect((await site.save(0, values)).status).toBe(200);
  expect((await site.entry("admin")).workspace).toEqual(values);
});

test("Connect opens only an https page on a host that the plugin names", async () => {
  await using site = await fixture();
  const good = "https://app.sample.example/connect";
  expect((await site.press("admin", "connect")).body).toEqual({
    result: { kind: "open", url: good },
  });
  expect(ids((await site.entry("admin")).actions)).toContain("disconnect");
  for (const url of [
    "http://app.sample.example/",
    "https://sample.example/",
    "https://evil.example/",
    "https://app.sample.example.evil.example/",
    "https://app.sample.example@evil.example/",
    "https://user:pass@app.sample.example/",
    "https://app.sample.example:8443/",
    "javascript:alert(1)",
    "/connect",
  ]) {
    site.fake.answer = async () => ({ kind: "open", url });
    const answer = await site.press("admin", "connect");
    expect(answer.status, url).toBe(502);
    expect(JSON.stringify(answer.body)).not.toContain("example");
  }
  site.fake.answer = async () => ({ kind: "open", url: good });
  expect((await site.press("admin", "test")).status).toBe(502);
  expect((await site.press("member", "link")).status).toBe(200);
});

test("an action that takes too long is stopped, and a second press is refused", async () => {
  await using site = await fixture(200);
  let ended = false;
  site.fake.answer = (_id, { signal }) =>
    new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => {
        ended = true;
        reject(new Error("stopped"));
      }),
    );
  const first = site.press("admin", "test");
  await waitFor(() => site.fake.pressed.length === 1);
  expect(await site.press("admin", "test")).toEqual({
    status: 409,
    body: { error: '"Test connection" is still running. Wait until it is done.' },
  });
  expect(await first).toEqual({
    status: 504,
    body: { error: "The plugin didn't answer in 0.2 seconds, so Paws stopped it." },
  });
  expect(ended).toBe(true);
  expect(site.fake.pressed).toHaveLength(1);

  // Why: Two people may link their accounts at the same time.
  const waiting = Promise.withResolvers<void>();
  site.fake.answer = async () => {
    await waiting.promise;
    return { kind: "message", text: "Done." };
  };
  const both = [site.press("member", "unlink"), site.press("other", "unlink")];
  await waitFor(() => site.fake.pressed.length === 3);
  waiting.resolve();
  expect((await Promise.all(both)).map(({ status }) => status)).toEqual([200, 200]);
  expect((await site.press("admin", "test")).status).toBe(200);
});

test("no secret is in an answer, an error or the log, and a press stores none", async () => {
  await using site = await fixture();
  const secret = "private-marker+1/2";
  const bind = (slot: string, value: string) =>
    site.call("admin", "POST", "", { id, slot, version: 0, secret: value });
  expect((await bind("access", ` ${secret} `)).status).toBe(200);
  expect((await bind("signing", PEM)).status).toBe(200);
  expect((await bind("account", "  \n ")).status).toBe(400);
  expect((await bind("account", "x".repeat(65_537))).status).toBe(400);
  expect((await site.entry("admin")).bindings).toMatchObject([
    { version: 1 },
    { version: 1 },
    { version: 0 },
  ]);

  const typed = "typed-marker-3";
  site.fake.answer = async (_id, { secrets }) => {
    const [key, pem, file] = ["access", "signing", "account"].map((slot) => secrets.get(slot)!);
    return {
      kind: "status",
      state: "rejected",
      facts: [
        { name: `Key ${key}`, text: `${encodeURIComponent(key!)} ${file}` },
        { name: "Key file", text: `${pem} ${pem!.split("\n")[1]}` },
      ],
    };
  };
  const shown = await site.press("admin", "test", { secrets: { account: typed } });
  expect(shown.body).toMatchObject({
    result: { facts: [{ name: "Key [redacted]", text: "[redacted] [redacted]" }, {}] },
  });
  const { secrets } = site.fake.pressed[0]!.context;
  expect([...secrets]).toEqual([
    ["access", secret],
    ["signing", PEM],
    ["account", typed],
  ]);
  expect((await site.press("admin", "test", { secrets: { nothing: typed } })).status).toBe(400);
  expect((await site.entry("admin")).bindings[2]).toMatchObject({ version: 0 });
  site.fake.answer = async (_id, context) => {
    throw new Error(`refused ${context.secrets.get("access")}`);
  };
  expect((await site.press("admin", "test")).body).toEqual({
    error: "The plugin couldn't do this. Try again.",
  });
  site.fake.answer = async (_id, context) => ({
    kind: "open",
    url: `https://app.sample.example/?key=${encodeURIComponent(context.secrets.get("access")!)}`,
  });
  expect((await site.press("admin", "connect")).status).toBe(502);
  site.fake.answer = async (_id, context) =>
    ({ kind: "other", text: context.secrets.get("access") }) as never;
  expect((await site.press("admin", "test")).status).toBe(502);
  site.fake.status = async ({ secrets: saved }) => ({
    connected: true,
    facts: [{ name: "Key", text: saved.get("access") ?? "" }],
  });
  expect((await site.entry("member")).member.status?.facts).toEqual([
    { name: "Key", text: "[redacted]" },
  ]);
  site.fake.status = async ({ secrets: saved }) => {
    throw new Error(`refused ${saved.get("access")}`);
  };
  const broken = await site.entry("admin");
  expect(broken).toMatchObject({ status: null, revision: 0 });
  expect(ids(broken.actions)).toEqual(["test", "connect", "disconnect", "refresh"]);

  const rows = await site.db.run((q) => q.all(q.orm.select().from(q.t.setting)));
  const audit = await site.db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  const everything = [...site.answers, ...site.lines, JSON.stringify([rows, audit])].join("\n");
  expect(site.lines.join("\n")).toContain(`plugin_action plugin=${id} action=test failed`);
  for (const part of [secret, encodeURIComponent(secret), typed, ...LINES])
    expect(everything).not.toContain(part);
});

test("two people who save at once: the later one has to reload", async () => {
  await using site = await fixture();
  const repository = { repository: "acme/web" };
  const saves = await Promise.all([
    site.put("admin", 0, { branch: "one" }, repository),
    site.put("admin", 0, { branch: "two" }, repository),
  ]);
  expect(saves.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(saves.find(({ status }) => status === 409)?.body).toEqual({
    error: "Settings changed. Reload before saving again.",
  });
  expect((await site.put("admin", 1, { branch: "three" }, repository)).body.revision).toBe(2);
  expect((await site.put("member", 1, { nickname: "Ada" })).status).toBe(409);
});

test("a member's values go when they leave, and a removed repository's stay hidden", async () => {
  await using site = await fixture();
  const rows = () =>
    site.db.run((q) =>
      q.all(q.orm.select({ holder: q.t.pluginScopedValue.scopeId }).from(q.t.pluginScopedValue)),
    );
  await site.put("member", 0, { nickname: "Ada" });
  await site.put("other", 0, { nickname: "Eve" });
  await site.put("admin", 0, { branch: "next" }, { repository: "acme/web" });
  const change = (userId: string, revoked: boolean) =>
    changeWorkspaceRevocation(site.db, {
      workspaceId,
      actorId: "admin",
      userId,
      revoked,
      now: Date.now(),
    });
  await change("member", true);
  expect((await rows()).map(({ holder }) => holder).sort()).toEqual(["acme/web", "other"]);
  await change("member", false);

  const map = (names: string[]) =>
    replaceWorkspaceRepositories(site.db, {
      workspaceId,
      actorId: "admin",
      repositories: names.map((repository) => ({ repository, teamId: "team" })),
      now: Date.now(),
    });
  await map(["acme/api"]);
  expect((await site.entry("admin")).repository.rows).toEqual([
    { repository: "acme/api", revision: 0, values: {} },
  ]);
  const repository = { repository: "acme/web" };
  expect((await site.put("admin", 1, { branch: "x" }, repository)).status).toBe(403);
  await map(["acme/web"]);
  expect((await site.entry("admin")).repository.rows).toEqual([
    { repository: "acme/web", revision: 1, values: { branch: "next" } },
  ]);
});

test("a plugin that is switched off keeps its page, without buttons or a member's part", async () => {
  await using site = await fixture();
  const { switches } = (await site.call("admin", "GET")).body;
  const { revision } = switches as { revision: number };
  const toggle = { id, enabled: false, expectedRevision: revision };
  const off = await site.call("admin", "PUT", "", toggle);
  expect(off.status).toBe(200);
  const entry = await site.entry("admin");
  expect(entry).toMatchObject({ actions: [], canEdit: true });
  for (const gone of ["member", "status"]) expect(entry).not.toHaveProperty(gone);
  expect((await site.press("admin", "test")).status).toBe(409);
  expect((await site.put("member", 0, { nickname: "Ada" })).status).toBe(409);
  expect(site.fake.pressed).toEqual([]);
});

test("a press that Paws never ended stops counting on its own", async () => {
  await using site = await fixture();
  const key = `plugin-action:${workspaceId}:${id}:test:`;
  const put = (until: number) =>
    seed(site.db, (q) =>
      q.orm
        .insert(q.t.setting)
        .values({ key, value: `${until} other`, updatedAt: 0 })
        .onConflictDoUpdate({ target: q.t.setting.key, set: { value: `${until} other` } }),
    );
  await put(Date.now() + 60_000);
  expect((await site.press("admin", "test")).status).toBe(409);
  await put(Date.now() - 1);
  expect((await site.press("admin", "test")).status).toBe(200);
  expect((await site.press("admin", "test")).status).toBe(200);
});
