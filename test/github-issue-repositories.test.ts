import { githubIssuesDefinition, githubIssuesTracker } from "./plugin-sources";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { createGitHubIssueCalls } from "../packages/plugin-github/src/host";
import { saveGitHubAppFields } from "../src/config";
import {
  pluginInUseSteps,
  readSetting,
  replaceSetting,
  replaceWorkspaceRepositories,
} from "../src/db";
import type { IssueStartRequest } from "../src/issue-intake";
import { pluginSettings } from "../src/loop";
import { createFakeIssueSource, type JsonValue } from "../src/plugins";
import type { RepositoryRows } from "../src/settings";
import {
  createGitHubIssueRoutes,
  githubIssueCredentials,
  stoppedGitHubIssues,
} from "../src/source-wiring";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

const PLUGIN = "issue-provider:github-issues";
const RECORD = "github-issues.v2:workspace";
const WEB = "demo/web";
const API = "demo/api";
const AGAIN =
  "The connection to GitHub has changed. Paws takes no issues here until you check it again.";
const WAITS = "Starts after a restart.";
const ada = { id: 42, type: "User", login: "ada" };
const app = {
  appId: "9",
  clientId: "client",
  clientSecret: "client-secret",
  webhookSecret: "synthetic-webhook-key",
  privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};
type Row = {
  repository: string;
  revision: number;
  values: Record<string, JsonValue>;
  note?: string;
  checkAgain?: boolean;
};

/* Why: A whole Paws around the plugin's page and GitHub's webhook. Only GitHub itself is played. */
async function setup() {
  let rows: RepositoryRows = stoppedGitHubIssues;
  let home = "";
  const installations = [{ definition: githubIssuesDefinition }];
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins(db, folder) {
      home = folder;
      const current: RepositoryRows = {
        list: (workspaceId, names) => rows.list(workspaceId, names),
        saving: (change) => rows.saving(change),
      };
      return {
        installations,
        forWorkspace: (id) => pluginSettings(db, async () => id, { installations }),
        repositoryRows: new Map([[PLUGIN, current]]),
      };
    },
  });
  const { db } = site;
  const github = {
    names: new Map([
      [55, WEB],
      [56, API],
    ]),
    installation: { id: 8, app_id: 9, suspended_at: null as string | null },
    verified: true,
    issues: "write",
    events: ["issues"],
    down: false,
    labels: [] as string[],
    calls: 0,
  };
  const idOf = (name: string) =>
    [...github.names].find(([, known]) => known.toLowerCase() === name.toLowerCase())?.[0];
  const issue = (number: number) => ({
    ...{ id: 100 + number, number, title: "Count the widgets", body: null, state: "open" },
    labels: github.labels.map((name) => ({ name })),
    updated_at: new Date().toISOString(),
  });
  const calls = createGitHubIssueCalls({
    tokenProvider: { mode: "app", tokenFor: async () => "fake" },
    client: {
      async request({ path }) {
        github.calls++;
        if (github.down) throw new Error("offline");
        if (path === "/user/42") return { status: 200, body: ada };
        const [, name = "", rest = ""] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path) ?? [];
        const id = idOf(name);
        if (id === undefined) return { status: 404, body: null };
        const { issues, events } = github;
        const answers: Record<string, unknown> = {
          "": { id, full_name: github.names.get(id), has_issues: true },
          "/installation": { ...github.installation, events, permissions: { issues } },
          "/collaborators/ada/permission": { user: ada, permission: "write" },
        };
        const number = /^\/issues\/(\d+)$/.exec(rest)?.[1];
        return { status: 200, body: number ? issue(Number(number)) : answers[rest] };
      },
    },
  });
  /* Why: What an admin does on the GitHub plugin's page. Each save counts as a new connection. */
  async function connect(repositories: string[], installationId = "8") {
    await seed(db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({
        ...{ installationId, repositories: JSON.stringify(repositories) },
        generation: ++generation,
      }),
    );
    await replaceWorkspaceRepositories(db, {
      ...{ workspaceId: "workspace", actorId: "admin", now: Date.now() },
      repositories: repositories.map((repository) => ({ repository, teamId: "team" })),
    });
  }
  let generation = 0;
  await saveGitHubAppFields(home, app);
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workspaceUser)
        .set({ githubId: ada.id })
        .where(eq(q.t.workspaceUser.id, "admin")),
    (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        ...{ workspaceId: "workspace", installationId: "8", secretId: "fake", repositories: "[]" },
      }),
  );
  await connect([WEB, API]);

  const starts: IssueStartRequest[] = [];
  let running: { stop(): Promise<void> } | undefined;
  let receive: ReturnType<typeof createGitHubIssueRoutes>["receive"];
  async function restart() {
    await running?.stop();
    const { intake } = await wireSources(db, {
      issueSources: [createFakeIssueSource()],
      handlers: {
        async start(request) {
          starts.push(request);
          return { kind: "started" };
        },
      },
    });
    running = intake;
    const credentials = githubIssueCredentials(db, home, async () => {
      const [row] = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceGithubConnection)));
      const { appId, clientId } = app;
      return {
        ...{ appId: github.installation.app_id === 9 ? appId : "12", clientId },
        ...{ installationId: row!.installationId, generation: row!.generation },
      };
    });
    const routes = createGitHubIssueRoutes(
      db,
      intake,
      credentials,
      calls,
      githubIssuesTracker,
      async (workspaceId) => workspaceId === "workspace" && github.verified,
    );
    await routes.start();
    rows = routes.rows;
    receive = async (body, request) => {
      const response = await routes.receive(body, request);
      await intake.drain();
      return response;
    };
  }
  await restart();

  let issues = 0;
  /* Invariant: Answers whether work started, for a new issue that just got the label. */
  async function label(
    repositoryId: number,
    name: string,
    { at = Date.now(), installation = 8 } = {},
  ) {
    github.labels = [name];
    const before = starts.length;
    const data = {
      ...{ action: "labeled", label: { name }, sender: ada, installation: { id: installation } },
      repository: { id: repositoryId, full_name: github.names.get(repositoryId) },
      issue: { ...issue(++issues), updated_at: new Date(at).toISOString() },
    };
    const body = JSON.stringify(data);
    const signature = createHmac("sha256", app.webhookSecret).update(body).digest("hex");
    const headers = {
      "x-hub-signature-256": `sha256=${signature}`,
      "x-github-event": "issues",
      "x-github-delivery": `delivery-${issues}`,
    };
    await receive(data, new Request("https://paws.test/", { method: "POST", headers, body }));
    return starts.length > before;
  }
  async function call(method: string, path = "", body?: unknown, member = false) {
    const response = await fetch(`${site.origin}/api/settings/plugins${path}`, {
      method,
      headers: {
        cookie: member ? site.cookie : site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": member ? site.csrfToken : site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  async function page() {
    const { entries } = (await call("GET")).body as {
      entries: { id: string; repository: { rows: Row[] } }[];
    };
    return entries.find(({ id }) => id === PLUGIN)!.repository.rows;
  }
  async function save(repository: string, values: object, member = false) {
    const expectedRevision =
      (await page()).find((row) => row.repository === repository)?.revision ?? 0;
    const body = { pluginId: PLUGIN, repository, expectedRevision, values };
    return call("PUT", "/values", body, member);
  }
  return {
    ...{ site, db, github, starts, connect, restart, label, call, page, save },
    stopPlugin: () => (rows = stoppedGitHubIssues),
    record: async () => JSON.parse((await readSetting(db, RECORD)) ?? "[]") as object[],
    async close() {
      await running?.stop();
      await site.close();
    },
  };
}

let paws: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  paws = await setup();
});
afterEach(() => paws.close());

test("two repositories, one with labels of its own, take issues with these labels after a restart", async () => {
  const { save, page, label, restart, starts } = paws;
  const own = { takeIssues: true, startLabel: "ready", reviewLabel: "needs review" };
  expect(await page()).toEqual([
    { repository: API, revision: 0, values: {} },
    { repository: WEB, revision: 0, values: {} },
  ]);
  expect(await save(WEB, { takeIssues: true })).toEqual({
    status: 200,
    body: { saved: true, note: WAITS, revision: 1, values: { takeIssues: true } },
  });
  expect(await save(API, own)).toMatchObject({ status: 200, body: { note: WAITS } });
  expect(await label(55, "paws:start")).toBe(false);
  const all = { id: PLUGIN, expectedRevision: 0, values: { startLabel: "go" } };
  expect((await paws.call("PUT", "", all)).status).toBe(200);
  await restart();
  expect(await page()).toEqual([
    { repository: API, revision: 1, values: own },
    { repository: WEB, revision: 1, values: { takeIssues: true } },
  ]);

  expect(await label(55, "go")).toBe(true);
  expect(await label(55, "ready")).toBe(false);
  // Why: A repository's own start label counts there, and the workspace's doesn't.
  expect(await label(56, "ready")).toBe(true);
  expect(await label(56, "go")).toBe(false);
  expect(await label(56, "paws:start")).toBe(false);
  expect(starts.map(({ repository }) => repository)).toEqual([WEB, API]);

  const changed = await save(API, { ...own, startLabel: "now" });
  expect(changed.body).toMatchObject({ note: "The changed labels count after a restart." });
  expect(await label(56, "now")).toBe(false);
  expect(await label(56, "ready")).toBe(true);
  await restart();
  expect(await label(56, "ready")).toBe(false);
  expect(await label(56, "now")).toBe(true);
});

test("a repository stays off and says why when a check fails", async () => {
  const { save, page, record, github, restart, label } = paws;
  const refused = async (error: string) => {
    expect(await save(WEB, { takeIssues: true })).toEqual({ status: 400, body: { error } });
    expect(await page()).toContainEqual({ repository: WEB, revision: 0, values: {} });
    expect(await record()).toEqual([]);
  };
  github.issues = "read";
  await refused("The GitHub App needs read and write access to Issues.");
  github.issues = "write";
  github.events = [];
  await refused("The GitHub App has to be subscribed to Issues events.");
  github.events = ["issues"];
  github.installation.suspended_at = "2026-01-01T00:00:00Z";
  await refused("The GitHub App is suspended on GitHub.");
  github.installation.suspended_at = null;
  github.names.delete(55);
  await refused("The GitHub App isn't installed on this repository.");
  github.names.set(55, WEB);
  github.down = true;
  await refused("GitHub didn't answer. Try again.");
  github.down = false;
  expect(await save(WEB, { takeIssues: true, startLabel: "PAWS:started" })).toEqual({
    status: 400,
    body: { error: "Choose three different labels." },
  });
  await restart();
  expect(await label(55, "paws:start")).toBe(false);

  for (const [name, member] of [
    [WEB, true],
    ["other/app", false],
  ] as const)
    expect((await save(name, { takeIssues: true }, member)).status).toBe(403);
  expect(await record()).toEqual([]);
});

test("turning a repository off refuses its next issue without a restart", async () => {
  const { save, restart, label, page, record } = paws;
  for (const name of [WEB, API]) await save(name, { takeIssues: true, startLabel: "go" });
  await restart();
  expect(await label(55, "go")).toBe(true);
  expect((await save(WEB, { startLabel: "go" })).status).toBe(200);
  expect(await label(55, "go")).toBe(false);
  expect(await label(56, "go")).toBe(true);
  expect(await page()).toContainEqual({
    repository: WEB,
    revision: 2,
    values: { startLabel: "go" },
  });
  expect(await record()).toMatchObject([{ repository: API }]);

  // Security: On again counts from then, so an issue from the time it was off starts nothing.
  const off = Date.now();
  expect((await save(WEB, { takeIssues: true, startLabel: "go" })).body).toMatchObject({
    note: WAITS,
  });
  expect(await label(55, "go")).toBe(false);
  await restart();
  expect(await label(55, "go", { at: off - 1000 })).toBe(false);
  expect(await label(55, "go")).toBe(true);
});

test("the switch and the record of the check start nothing without each other", async () => {
  const { db, save, restart, label, page, record } = paws;
  await save(WEB, { takeIssues: true });
  await restart();
  const saved = (await readSetting(db, RECORD))!;
  expect(await label(55, "paws:start", { installation: 7 })).toBe(false);
  for (const damaged of ["[]", "{", saved.replace('"since"', '"until"')]) {
    expect(await replaceSetting(db, RECORD, await readSetting(db, RECORD), damaged)).toBe(true);
    expect(await label(55, "paws:start")).toBe(false);
    await restart();
    expect(await label(55, "paws:start")).toBe(false);
    expect(await page()).toContainEqual(
      expect.objectContaining({ repository: WEB, note: AGAIN, checkAgain: true }),
    );
  }
  expect(await replaceSetting(db, RECORD, await readSetting(db, RECORD), saved)).toBe(true);
  await restart();
  expect(await label(55, "paws:start")).toBe(true);
  await seed(db, (q) => q.orm.update(q.t.pluginScopedValue).set({ values: "{}" }));
  expect(await record()).toHaveLength(1);
  expect(await label(55, "paws:start")).toBe(false);
  await restart();
  expect(await label(55, "paws:start")).toBe(false);
});

test("a renamed repository keeps its switch and labels, and another one with its old name stays off", async () => {
  const { save, restart, label, page, github, connect, record } = paws;
  const values = { takeIssues: true, startLabel: "ready" };
  await save(WEB, values);
  await restart();
  github.names.set(55, "demo/site");
  github.names.set(57, WEB);
  // Security: The name alone never counts. The new repository behind it has another number.
  expect(await label(57, "ready")).toBe(false);
  await connect(["demo/site", API]);
  expect(await page()).toEqual([
    { repository: API, revision: 0, values: {} },
    { repository: "demo/site", revision: 1, values, note: AGAIN, checkAgain: true },
  ]);
  expect(await label(55, "ready")).toBe(false);
  expect(await save("demo/site", values)).toMatchObject({ status: 200, body: { note: WAITS } });
  expect(await record()).toMatchObject([{ repository: "demo/site", repositoryId: 55 }]);
  await restart();
  expect(await label(55, "ready")).toBe(true);

  await connect(["demo/site", API, WEB]);
  expect(await page()).toContainEqual({ repository: WEB, revision: 0, values: {} });
  await restart();
  expect(await label(57, "ready")).toBe(false);
});

test("a repository that leaves the connection has no row and takes nothing, and its values stay", async () => {
  const { db, save, restart, label, page, connect } = paws;
  const values = { takeIssues: true, startLabel: "ready" };
  await save(WEB, values);
  await restart();
  const inUse = () => db.run((q) => pluginInUseSteps(q, "issue-provider", "github-issues"));
  expect(await inUse()).toBe(true);
  await connect([API]);
  expect(await page()).toEqual([{ repository: API, revision: 0, values: {} }]);
  expect(await label(55, "ready")).toBe(false);
  await restart();
  expect(await label(55, "ready")).toBe(false);
  expect(await inUse()).toBe(false);

  await connect([API, WEB]);
  expect(await page()).toContainEqual({
    repository: WEB,
    revision: 1,
    values,
    note: AGAIN,
    checkAgain: true,
  });
  expect(await label(55, "ready")).toBe(false);
});

test("with another App every repository waits until it is checked again", async () => {
  const { call, save, restart, label, page, github, connect } = paws;
  for (const name of [WEB, API]) await save(name, { takeIssues: true });
  await restart();
  expect(await label(55, "paws:start")).toBe(true);
  const before = Date.now();
  github.installation.id = 21;
  await connect([WEB, API], "21");
  const notes = async () => (await page()).map(({ note, checkAgain }) => [note, checkAgain]);
  const again = [AGAIN, true];
  expect(await notes()).toEqual([again, again]);
  // Why: The plugin's page is for admins, and the plugin has nothing that a member sets.
  expect((await call("GET", "", undefined, true)).body).toEqual({ entries: [] });
  expect(await label(55, "paws:start", { installation: 21 })).toBe(false);
  await restart();
  expect(await notes()).toEqual([again, again]);
  expect(await label(55, "paws:start", { installation: 21 })).toBe(false);

  github.issues = "read";
  expect((await save(WEB, { takeIssues: true })).status).toBe(400);
  expect(await notes()).toEqual([again, again]);
  github.issues = "write";
  expect((await save(WEB, { takeIssues: true })).status).toBe(200);
  expect(await notes()).toEqual([again, [WAITS, undefined]]);
  await restart();
  expect(await notes()).toEqual([again, [undefined, undefined]]);
  const at = { installation: 21, at: before - 1000 };
  expect(await label(55, "paws:start", at)).toBe(false);
  expect(await label(55, "paws:start", { installation: 21 })).toBe(true);
  expect(await label(56, "paws:start", { installation: 21 })).toBe(false);
});

test("while the plugin doesn't run, a repository can only be turned off", async () => {
  const { save, page, record, stopPlugin } = paws;
  await save(WEB, { takeIssues: true });
  stopPlugin();
  expect(await save(API, { takeIssues: true })).toEqual({
    status: 400,
    body: {
      error:
        "This plugin isn't running, so Paws can't check the repository. Start the plugin first.",
    },
  });
  expect(await page()).toContainEqual({
    repository: WEB,
    revision: 1,
    values: { takeIssues: true },
  });
  expect((await save(WEB, {})).status).toBe(200);
  expect(await record()).toEqual([]);
});

test("a repository that only an older Paws turned on stays off, and nothing stored is deleted", async () => {
  const { db, page, restart, label } = paws;
  const old = "github-issues.v1:workspace";
  const stored = JSON.stringify([{ repository: WEB, repositoryId: 55, since: 0 }]);
  expect(await replaceSetting(db, old, null, stored)).toBe(true);
  await restart();
  expect(await label(55, "paws:start")).toBe(false);
  expect(await page()).toContainEqual({ repository: WEB, revision: 0, values: {} });
  expect(await readSetting(db, old)).toBe(stored);
});

test("a managed webhook needs signed delivery before activation and while serving issues", async () => {
  const { github, save, page, restart, label, record } = paws;
  github.verified = false;
  expect((await save(WEB, { takeIssues: true })).status).toBe(400);
  expect(await record()).toEqual([]);
  expect((await page()).find((entry) => entry.repository === WEB)?.note).toContain(
    "signed delivery",
  );
  github.verified = true;
  expect((await save(WEB, { takeIssues: true })).status).toBe(200);
  await restart();
  expect(await label(55, "paws:start")).toBe(true);
  github.verified = false;
  expect(await label(55, "paws:start")).toBe(false);
  expect((await save(WEB, {})).status).toBe(200);
  expect(await record()).toEqual([]);
});
