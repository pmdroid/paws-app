import { githubIssuesDefinition, githubIssuesTracker } from "./plugin-sources";
import { checkNewWorkIssue } from "./source-new-work";
import { checkSourceFollowUps, sourceCases } from "./source-follow-ups";
import { checkSourceFreshStart, setState } from "./source-fresh-start";
import { followUpMember } from "./follow-up-member";
import { test, expect } from "bun:test";
import { generateKeyPairSync, createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { createGitHubIssueCalls } from "../packages/plugin-github/src/host";
import { checkGitHubSignature } from "../packages/plugin-github/src/github";
import {
  createFakeIssueSource,
  createPluginRegistry,
  resolvePluginInputs,
  runIssueProviderContract,
  type RepositoryTracker,
  type RepositoryTrackerOptions,
} from "../src/plugins";
import { CodeHostError } from "../src/core";
import { tempHome } from "./helpers";
import { issueAsker, issueClock, seedWork, sendTwice } from "./plugin-issue-fixture";
import { wireSources } from "./wire-sources";
import {
  applyWorkItemEvent,
  ISSUE_SOURCE_TARGET,
  OutboxDispatcher,
  pluginInUseSteps,
  recordConfirmedRemoteMerge,
  recordItemPullRequest,
  replaceSetting,
  type Db,
} from "../src/db";
import { type IssueStartRequest } from "../src/issue-intake";
import {
  readScopedPluginSettingsSteps,
  saveScopedPluginSettingsSteps,
} from "../src/plugin-settings";
import type { RepositoryRows } from "../src/settings";
import { startInstalledPlugins } from "../src/plugin-packages";
import { createGitHubIssueRoutes, registerGitHubIssues } from "../src/source-wiring";
import { startWorkFromIssue } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { postGitHubWebhook } from "./github-host";
import { installPackagedPlugin, packagedPlugin } from "./packaged-plugin";

const built = (await packagedPlugin("github-issues")) as { default: () => RepositoryTracker };
const tracker = built.default();

const secret = "synthetic-webhook-key";
const fakeTokens = { mode: "app" as const, tokenFor: async () => "fake" };
const repository = "demo/tools";
const repo = { id: 55, full_name: repository };
const sender = { id: 42, type: "User", login: "alex" };
const now = Date.parse("2026-10-03T12:00:00Z");
const trigger = { name: "paws:start" };
const issue = {
  number: 7,
  id: 92,
  title: "Set a default",
  body: "Use UTC.",
  labels: [trigger, { name: "feature" }],
  state: "open",
  updated_at: new Date(now).toISOString(),
};
const event = {
  action: "labeled",
  label: trigger,
  installation: { id: 8 },
  repository: repo,
  issue,
  sender,
};
const externalId = "demo/tools#7";
const root = "/repos/" + repository;
const path = root + "/issues/7";
function delivery(data: unknown = event, key = secret) {
  const body = Buffer.from(JSON.stringify(data));
  return {
    body,
    receivedAtMs: now,
    headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
      "x-github-event": "issues",
      "x-github-delivery": "abc",
    },
  };
}
type NewIssue = {
  id: number;
  number: number;
  state: string;
  labels: { name: string }[];
  updated_at: string;
  title: string;
  body: string;
  created_at: string;
  user: { type: string };
  performed_via_github_app: { id: number } | null;
};
function fake() {
  const creates: string[] = [];
  /* Why: What GitHub does with new issues. `before` breaks a request that never arrives, `after` loses an answer. */
  const newIssues = {
    rows: [] as NewIssue[],
    sent: [] as Record<string, unknown>[],
    before: null as Error | null,
    after: null as Error | null,
    status: 201,
    shows: () => true,
    at: () => Date.now(),
  };
  const row = structuredClone(issue);
  const comments: { body: string; performed_via_github_app: { id: number } }[] = [];
  const access = { enabled: true, issuesEvents: true, issuesWrite: true };
  const grant = { user: { ...sender }, permission: "write" };
  const currentRepo = { ...repo };
  const options: RepositoryTrackerOptions = {
    instance: "github-issues-8-55",
    repository,
    repositoryId: 55,
    installationId: 8,
    appId: 9,
    verify: (body, signature) => checkGitHubSignature({ body, signature, secret }).ok,
    binding: async () => access,
    async request(input) {
      const { method, path: url, body } = input;
      const ok = (value: unknown) => ({ body: value, status: 200 });
      if (method === "POST" && url === root + "/issues") {
        creates.push(url);
        if (newIssues.before) throw newIssues.before;
        if (newIssues.status !== 201) return { status: newIssues.status, body: {} };
        const sent = body as { title: string; body: string };
        newIssues.sent.push(sent);
        const number = 100 + newIssues.rows.length;
        const at = new Date(newIssues.at()).toISOString();
        const made = {
          ...{ labels: [], ...sent, id: 1000 + number, number, state: "open" },
          ...{ created_at: at, updated_at: at },
          user: { type: "Bot" },
          performed_via_github_app: { id: 9 },
        };
        newIssues.rows.unshift(made);
        if (newIssues.after) throw newIssues.after;
        return { status: 201, body: made };
      }
      if (method === "GET" && url.startsWith(root + "/issues?")) {
        const query = new URLSearchParams(url.slice(url.indexOf("?")));
        const since = Date.parse(query.get("since")!);
        const page = Number(query.get("page"));
        if (!newIssues.shows()) return ok([]);
        const rows = newIssues.rows
          .filter((r) => Date.parse(r.created_at) >= since)
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return ok(rows.slice((page - 1) * 100, page * 100));
      }
      if (method === "GET") {
        if (url === root) return ok(currentRepo);
        if (url === path) return ok(row);
        const made = newIssues.rows.find(({ number }) => url === `${root}/issues/${number}`);
        if (made) return ok(made);
        if (url === "/user/42") return ok(sender);
        if (url === root + "/collaborators/alex/permission") return ok(grant);
        if (url.startsWith(path + "/comments?")) return ok(comments);
        return { status: 404, body: null };
      }
      if (method === "POST" && url === path + "/comments") {
        comments.push({
          body: (body as { body: string }).body,
          performed_via_github_app: { id: 9 },
        });
      } else if (method === "POST" && url === path + "/labels") {
        for (const name of (body as { labels: string[] }).labels) row.labels.push({ name });
      } else if (method === "DELETE" && url.startsWith(path + "/labels/")) {
        row.labels = row.labels.filter(
          (l) => l.name !== decodeURIComponent(url.slice((path + "/labels/").length)),
        );
      } else if (method === "PATCH" && url === path) Object.assign(row, body);
      else throw new Error("Unexpected fake request " + method + " " + url);
      return ok({});
    },
  };
  return {
    options,
    creates,
    newIssues,
    row,
    comments,
    access,
    grant,
    currentRepo,
    ...tracker.create(options),
  };
}
test("GitHub Issues passes the provider contract without a conversation mirror", async () => {
  const { provider, instance, comments, row } = fake();
  const results = await runIssueProviderContract({
    provider,
    instance,
    issue: { key: "GH-55-7", externalId },
    actor: { id: "42" },
    missingExternalId: "demo/tools#8",
    signedWebhook: () => delivery(),
    tamperedWebhook: () => delivery(event, "another-app"),
    staleWebhook: () => ({ ...delivery(), receivedAtMs: now + 700_000 }),
  });
  expect(results.filter((r) => !r.ok)).toEqual([]);
  expect(comments).toHaveLength(1);
  expect(row).toMatchObject({ state: "closed", state_reason: "completed" });
});
test("GitHub Issues shows the text of a link as plain text", async () => {
  const { provider, comments } = fake();
  const link = { url: "https://paws.example.test/workflows#a", title: "Take [one] off, @bo." };
  await provider.postSessionLink(externalId, link);
  expect(comments[0]?.body).toStartWith(`Paws: [Take \\[one\\] off, @\u200bbo.](${link.url})\n\n`);
});
async function pluginIssues() {
  const { db, close } = await tempStore();
  const github = fake();
  await seedWork(db, "github-issues", externalId);
  const clock = issueClock(now);
  github.newIssues.at = clock.now;
  const ask = issueAsker(db, clock, () => github.provider);
  return { ...github, clock, ask, close };
}
test("a plugin's issue lands in the original one's repository, links back and notifies nobody", async () => {
  const { ask, newIssues, provider, close } = await pluginIssues();
  try {
    const text = { title: "Tell @alex", body: "Ask @alex or @demo/team." };
    expect(await ask(text)).toEqual({
      ...{ kind: "created", key: "demo/tools#100" },
      url: "https://github.com/demo/tools/issues/100",
    });
    expect(newIssues.sent).toEqual([
      {
        title: "Tell @\u200balex",
        body: expect.stringMatching(
          /^From \[demo\/tools#7\]\(https:\/\/github\.com\/demo\/tools\/issues\/7\)\. \[Work in Paws\]\(https:\/\/paws\.example\.test\/issues\/work\)\.\n\nAsk @\u200balex or @\u200bdemo\/team\.\n\n<!-- paws-id: [\w-]{36} -->$/,
        ),
      },
    ]);
    // Invariant: The App's own issue asks for no work, whatever its labels are.
    const opened = { ...issue, number: 100, body: String(newIssues.sent[0]!.body) };
    const bot = { ...sender, type: "Bot" };
    for (const action of ["opened", "labeled"])
      expect(
        await provider.webhook(delivery({ ...event, action, issue: opened, sender: bot })),
      ).toMatchObject({ verified: true, events: [] });
  } finally {
    await close();
  }
});
test("a new issue in the repository has the key of its events, no label and nobody assigned, and is made once", async () => {
  const { provider, newIssues, access } = fake();
  const clock = issueClock(now);
  newIssues.at = clock.now;
  expect(await provider.places!(null)).toEqual({
    ...{ items: [{ id: repository, name: repository }], next: null },
  });
  const made = await sendTwice(provider, repository, clock, {
    lose: () => (newIssues.after = new Error("socket closed")),
    keep: () => (newIssues.after = null),
    count: () => newIssues.rows.length,
  });
  expect(made as object).toEqual({
    ...{ kind: "created", externalId: "demo/tools#100", key: "GH-55-100" },
    url: "https://github.com/demo/tools/issues/100",
  });
  expect(newIssues.sent).toEqual([
    {
      title: "Fix the shelf",
      body: expect.stringMatching(
        /^\[Work in Paws\]\(https:\/\/paws\.example\.test\/issues\/work\)\.\n\nIt is crooked\.\n\n<!-- paws-id: [\w-]{36} -->$/,
      ),
    },
  ]);
  const request = { id: crypto.randomUUID(), title: "Another", body: "", workUrl: null };
  expect(await provider.create!({ ...request, place: "demo/api" })).toMatchObject({
    kind: "refused",
  });
  access.enabled = false;
  expect(await provider.create!({ ...request, place: repository })).toMatchObject({
    kind: "refused",
  });
  expect(newIssues.sent).toHaveLength(1);
});
test("work that begins in Paws gets its issue in the repository, and starts from it", async () => {
  const github = fake();
  github.newIssues.at = () => now;
  const { key } = await checkNewWorkIssue(github, repository, {
    at: now,
    lose: () => (github.newIssues.after = new Error("socket closed")),
    count: () => github.newIssues.rows.length,
  });
  expect(key).toBe("GH-55-100");
  const { named } = github.provider;
  const address = "https://github.com/demo/tools/issues/100";
  for (const text of ["100", "#100", "GH-55-100", "demo/tools#100", address, `${address}#note`])
    expect(named!(text)).toBe("demo/tools#100");
  for (const text of ["GH-56-100", "demo/api#100", "tools", "0", `${address}x`])
    expect(named!(text)).toBeNull();
});
test("a lost answer from GitHub finds the issue, also when it shows up late, and never makes a second one", async () => {
  const { ask, newIssues, creates, clock, close } = await pluginIssues();
  try {
    newIssues.after = new Error("socket closed");
    expect(await ask()).toMatchObject({ kind: "created", key: "demo/tools#100" });
    expect(clock.waits).toEqual([]);

    const visible = clock.at + 20_000;
    newIssues.shows = () => clock.at >= visible;
    expect(await ask({ key: "late" })).toMatchObject({ kind: "created", key: "demo/tools#101" });
    expect(clock.waits).toEqual([30_000]);

    newIssues.before = new Error("socket closed");
    expect(await ask({ key: "never" })).toMatchObject({ kind: "uncertain" });
    newIssues.before = null;
    expect(await ask({ key: "never" })).toMatchObject({ kind: "uncertain" });
    expect([creates.length, newIssues.rows.length]).toEqual([3, 2]);
  } finally {
    await close();
  }
});
test("only the App's own issue counts, and more than 300 new ones leave the answer uncertain", async () => {
  const { ask, newIssues, clock, close } = await pluginIssues();
  try {
    const mine = () => newIssues.rows[0]!;
    for (const copied of [
      { user: { type: "User" }, performed_via_github_app: null },
      { user: { type: "Bot" }, performed_via_github_app: { id: 10 } },
    ]) {
      newIssues.after = new Error("socket closed");
      newIssues.shows = () => {
        Object.assign(mine(), copied);
        return true;
      };
      expect(await ask({ key: JSON.stringify(copied) })).toMatchObject({ kind: "uncertain" });
    }
    newIssues.shows = () => true;
    const newer = new Date(clock.at + 60 * 60_000).toISOString();
    const other = { ...mine(), body: "Another issue", created_at: newer };
    for (const [others, kind] of [
      [299, "created"],
      [300, "uncertain"],
    ] as const) {
      newIssues.rows = Array(others).fill(other);
      expect(await ask({ key: `crowd-${others}` })).toMatchObject({ kind });
    }
    expect(clock.waits).toHaveLength(3);
  } finally {
    await close();
  }
});
test("a refusal or a rate limit from GitHub keeps the request for the next ask", async () => {
  const { ask, newIssues, row, options, close } = await pluginIssues();
  try {
    const refused = { kind: "refused", why: "unavailable" };
    newIssues.status = 410;
    expect(await ask()).toMatchObject(refused);
    newIssues.status = 201;
    newIssues.before = new CodeHostError("rate_limited", "slow down");
    expect(await ask()).toEqual({
      ...refused,
      reason: "GitHub takes no more requests right now. Ask again later.",
    } as Awaited<ReturnType<typeof ask>>);
    newIssues.before = null;
    const { request } = options;
    options.request = async () => {
      throw new Error("socket closed");
    };
    expect(await ask()).toMatchObject({ ...refused, reason: expect.stringContaining("answer") });
    options.request = request;
    const { number } = row;
    row.number = 8;
    expect(await ask()).toMatchObject({ ...refused, reason: expect.stringContaining("gone") });
    row.number = number;
    expect(await ask()).toMatchObject({ kind: "created" });
    expect(newIssues.rows).toHaveLength(1);
  } finally {
    await close();
  }
});
test("workspace label names have defaults and cannot be overridden in a repository", () => {
  const registry = createPluginRegistry([{ definition: githubIssuesDefinition }]);
  const id = "issue-provider:github-issues";
  const values = { [id]: { startLabel: "start work" } };
  expect(resolvePluginInputs(registry, values)[0]?.values).toMatchObject({
    startLabel: "start work",
    reviewLabel: "paws:in-review",
  });
  expect(() =>
    resolvePluginInputs(registry, {}, { source: "trusted-main", commit: "abcd", values }),
  ).toThrow();
  expect(() =>
    tracker.create({ ...fake().options, values: { startLabel: "PAWS:started" } }),
  ).toThrow();
});
test("rejects wrong installations, app events, pull requests and unrelated labels as starts", async () => {
  const { provider, access } = fake();
  for (const patch of [
    { installation: { id: 7 } },
    { repository: { ...repo, id: 60 } },
    { repository: { ...repo, full_name: "elsewhere/tools" } },
    { issue: { ...issue, pull_request: {} } },
    { issue: { ...issue, labels: [] } },
    { sender: { ...sender, type: "Bot" } },
    { performed_via_github_app: { id: 9 } },
    { label: { name: "other" } },
    { action: "edited" },
  ]) {
    const result = await provider.webhook(delivery({ ...event, ...patch }));
    expect(result.verified && result.events.some((e) => e.event === "start_requested")).toBe(false);
  }
  expect(await provider.webhook(delivery({ ...event, action: "edited" }))).toMatchObject({
    events: [{ event: "issue_changed" }],
  });
  expect(
    await provider.webhook(
      delivery({
        ...event,
        action: "closed",
        issue: { ...issue, state: "closed", state_reason: "not_planned" },
      }),
    ),
  ).toMatchObject({ events: [{ event: "issue_closed", outcome: "cancelled" }] });
  access.enabled = false;
  expect(await provider.webhook(delivery())).toMatchObject({ events: [] });
  access.issuesEvents = false;
  access.issuesWrite = false;
  expect((await provider.health!()).map((r) => r.ok)).toEqual([false, false]);
});
test("rechecks the actor's immutable id, current write permission and repository at dispatch", async () => {
  const { provider, currentRepo, grant } = fake();
  const actor = { id: "42" };
  expect(await provider.resolveActor(actor)).toEqual({ id: "42", name: "alex", email: null });
  grant.user.id = 51;
  expect(await provider.resolveActor(actor)).toBeNull();
  grant.user.id = 42;
  grant.permission = "read";
  expect(await provider.resolveActor(actor)).toBeNull();
  currentRepo.id = 58;
  await expect(provider.resolveActor(actor)).rejects.toThrow("binding");
  await expect(provider.setStatus("other/repo#7", "done")).rejects.toThrow("outside");
});
test("an open issue without the start label loads, and asks for no work", async () => {
  const { provider, row } = fake();
  expect(await provider.accepts!((await provider.load(externalId))!)).toBe(true);
  row.labels = [{ name: "feature" }];
  const loaded = (await provider.load(externalId))!;
  expect(loaded).toMatchObject({ key: "GH-55-7", labels: ["feature"] });
  expect(await provider.accepts!(loaded)).toBe(false);
  row.state = "closed";
  expect(await provider.load(externalId)).toBeNull();
});
test("disconnecting during the final issue read prevents closing it after merge", async () => {
  const { options, row, access, provider } = fake();
  const request = options.request;
  options.request = async (input) => {
    const result = await request(input);
    if (input.method === "GET" && input.path === path) access.enabled = false;
    return result;
  };
  await expect(provider.setStatus(externalId, "done")).rejects.toThrow("binding");
  expect(row.state).toBe("open");
});
test("disconnecting during comment lookup prevents publishing the session link", async () => {
  const { options, comments, access, provider } = fake();
  const request = options.request;
  options.request = async (input) => {
    const result = await request(input);
    if (input.path.startsWith(path + "/comments?")) access.enabled = false;
    return result;
  };
  const link = { url: "https://paws.example.test/dashboard/issues/a", title: "Paws session" };
  await expect(provider.postSessionLink(externalId, link)).rejects.toThrow("binding");
  expect(comments).toHaveLength(0);
});
test("started and review labels preserve other labels, cancellation leaves the issue open", async () => {
  const { provider, row } = fake();
  await provider.setStatus(externalId, "started");
  expect(row.labels).toContainEqual({ name: "paws:started" });
  await provider.setStatus(externalId, "in_review");
  expect(row.labels).toEqual([...issue.labels, { name: "paws:in-review" }]);
  await provider.setStatus(externalId, "cancelled");
  expect(row.state).toBe("open");
  expect(row.labels).toEqual(issue.labels);
});
async function seedDemoMember(db: Db) {
  const workspaceId = "w",
    userId = "u";
  await seed(
    db,
    (q) => q.orm.insert(q.t.workspace).values({ id: workspaceId, name: "Demo", createdAt: now }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: userId, name: "Sam", githubId: 42, email: "sam@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId,
        userId,
        role: "admin",
        active: 1,
        source: "invite",
        checkedAt: now,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceRepository).values({ workspaceId, repository, teamId: "team" }),
    (q) =>
      q.orm.insert(q.t.workspaceGithubConnection).values({
        workspaceId,
        installationId: "8",
        secretId: "fake",
        repositories: JSON.stringify([repository]),
      }),
  );
}
test("Start fresh begins again on an open issue that still has the start label", async () => {
  const { db: store, close } = await tempStore();
  const { row, access, options } = fake();
  const { intake } = await wireSources(store, {
    issueSources: [createFakeIssueSource()],
    now: () => now,
  });
  try {
    const principal = { workspaceId: "w", userId: "u" };
    await seedDemoMember(store);
    const { instance } = registerGitHubIssues(store, intake, tracker, {
      ...{ workspaceId: "w", repository, repositoryId: 55, generation: 0 },
      app: { appId: "9", installationId: "8", privateKeyPem: "" },
      github: createGitHubIssueCalls({
        tokenProvider: fakeTokens,
        client: {
          request: (input) => options.request({ ...input, method: input.method as "GET" }),
        },
      }),
      webhookSecret: secret,
      access: options.binding,
    });
    const request = delivery();
    await intake.handleWebhook(
      instance,
      new Request("https://example.test/", {
        ...{ method: "POST", body: request.body, headers: request.headers },
      }),
    );
    await intake.drain();
    const { freshIssue } = intake;
    const { db, fresh, press } = await checkSourceFreshStart(store, {
      ...{ name: "github-issues", label: tracker.label },
      ...{ principal, freshIssue },
    });
    expect(tracker.label).toBe("GitHub Issues");
    await setState(db, fresh.id, "cancelled");
    const gone = {
      status: 409,
      error:
        "The issue is gone from GitHub Issues, closed or no longer set up for Paws, so this work can't start fresh.",
    };
    row.state = "closed";
    expect(await press(fresh.id, "closed")).toEqual(gone);
    row.state = "open";
    const labels = row.labels;
    row.labels = [];
    expect(await press(fresh.id, "label")).toEqual(gone);
    row.labels = labels;
    access.enabled = false;
    expect((await press(fresh.id, "switched-off")).status).toBe(409);
    access.enabled = true;
    // Why: A repository connected again gets a new instance, and its issues stay the same.
    await seed(db, (q) => q.orm.update(q.t.workItem).set({ issueInstance: "github-issues-7-55" }));
    expect(await press(fresh.id, "reconnected")).toEqual({ status: 200, error: null });
  } finally {
    await intake.stop();
    await close();
  }
}, 30000);
test("a replay with a new delivery header starts once, with the bound repository and one session link", async () => {
  const { db, close } = await tempStore();
  const { options, comments, grant, row } = fake();
  const starts: IssueStartRequest[] = [];
  const { intake, deliverIssueUpdate } = await wireSources(db, {
    issueSources: [createFakeIssueSource()],
    now: () => now,
    handlers: {
      async start(request) {
        starts.push(request);
        return startWorkFromIssue(db, request, { now: () => now });
      },
      async changed() {},
      async closed() {},
    },
  });
  try {
    const workspaceId = "w",
      userId = "u";
    await seedDemoMember(db);
    const { instance, provider } = registerGitHubIssues(db, intake, tracker, {
      workspaceId,
      repository,
      repositoryId: 55,
      generation: 0,
      app: {
        appId: "9",
        installationId: "8",
        privateKeyPem: "",
      },
      github: createGitHubIssueCalls({
        tokenProvider: fakeTokens,
        client: {
          request(input) {
            if (input.method === "PUT") throw new Error("Unexpected replacement");
            return options.request({ ...input, method: input.method });
          },
        },
      }),
      webhookSecret: secret,
      access: options.binding,
    });
    async function send(guid: string, data = event) {
      const request = delivery(data);
      const result = await intake.handleWebhook(
        instance,
        new Request("https://example.test/", {
          method: "POST",
          body: request.body,
          headers: { ...request.headers, "x-github-delivery": guid },
        }),
      );
      await intake.drain();
      return result.status;
    }
    const other = delivery(event, "unrelated-app");
    const forged = await intake.handleWebhook(
      instance,
      new Request("https://example.test/", {
        method: "POST",
        body: other.body,
        headers: other.headers,
      }),
    );
    expect(forged.status).toBe(401);
    // Why: Somebody took the label off before Paws read the issue.
    const labels = row.labels;
    row.labels = [];
    const before = { ...issue, updated_at: new Date(now - 1000).toISOString() };
    expect(await send("label-gone", { ...event, issue: before })).toBe(200);
    expect(starts).toHaveLength(0);
    row.labels = labels;
    expect(await send("abc")).toBe(200);
    expect(await send("replay")).toBe(200);
    expect(starts).toHaveLength(1);
    const saved = await db.run((q) =>
      q.all(
        q.orm
          .select({ repository: q.t.workStart.repository, proposedBy: q.t.workStart.proposedBy })
          .from(q.t.workStart),
      ),
    );
    expect(saved).toEqual([{ repository, proposedBy: userId }]);
    expect(starts[0]).toMatchObject({
      owner: { workspaceId, userId },
      repository,
      brief: { title: issue.title, description: issue.body, labels: ["paws:start", "feature"] },
      closingLine: "Closes demo/tools#7",
    });
    const [item] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    const itemId = item!.id;
    let clock = Date.now();
    const outbox = new OutboxDispatcher(
      db,
      { now: () => clock, mono: () => performance.now() },
      { claims: true },
    );
    outbox.setHandler(async () => {});
    outbox.setTargetHandler(ISSUE_SOURCE_TARGET, deliverIssueUpdate);
    async function deliver() {
      for (let i = 0; i < 8; i++) {
        clock += 60000;
        await outbox.tick();
        await outbox.idle();
      }
    }
    await deliver();
    const url = "https://paws.example.test/dashboard/issues/" + itemId;
    expect(comments[0]?.body).toContain(url);
    await provider.postSessionLink(externalId, { url, title: "Paws session" });
    expect(comments).toHaveLength(1);
    expect(row.labels).toContainEqual({ name: "paws:started" });
    const pull = { itemId, pullNumber: 12, pullUrl: "https://github.com/demo/tools/pull/12" };
    await recordItemPullRequest(db, { ...pull, openedAt: now + 1 });
    await deliver();
    expect(row.labels).toContainEqual({ name: "paws:in-review" });
    await recordConfirmedRemoteMerge(db, {
      ...pull,
      repositoryOwner: "demo",
      repositoryName: "tools",
      mergeSha: "a".repeat(40),
      confirmedAt: now + 2,
    });
    await applyWorkItemEvent(db, itemId, "dispatched", {});
    await applyWorkItemEvent(db, itemId, "closeout_accepted", {});
    await applyWorkItemEvent(db, itemId, "merge_accepted", {});
    await deliver();
    expect(row).toMatchObject({ state: "closed", state_reason: "completed" });
    expect(comments).toHaveLength(1);
    row.state = "open";
    const requested = (seconds: number) => ({
      ...event,
      issue: { ...issue, updated_at: new Date(now + seconds * 1000).toISOString() },
    });
    grant.permission = "read";
    await send("lost-write", requested(1));
    grant.permission = "write";
    await seed(db, (q) => q.orm.update(q.t.workspaceUser).set({ githubId: 50 }));
    await send("wrong-member", requested(2));
    await seed(
      db,
      (q) => q.orm.update(q.t.workspaceUser).set({ githubId: 42 }),
      (q) => q.orm.update(q.t.workspaceMember).set({ active: 0 }),
    );
    await send("revoked", requested(3));
    await seed(db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({ installationId: "47" }),
    );
    expect(await send("wrong-install", requested(4))).toBe(503);
    await expect(provider.setStatus(externalId, "done")).rejects.toThrow("binding");
    expect(row.state).toBe("open");
    await seed(db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({ installationId: "8", generation: 1 }),
    );
    expect(await send("rotated-credentials", requested(5))).toBe(503);
    expect(starts).toHaveLength(1);
  } finally {
    await intake.stop();
    await close();
  }
}, 30000);

/* Why: Saves like the plugin's page. Answers why Paws refused it, or "saved". */
async function takeIssues(
  db: Db,
  rows: RepositoryRows,
  workspaceId: string,
  name: string,
  on: boolean,
) {
  const target = { definition: tracker.definition, workspaceId, scope: "repository" } as const;
  const values = { takeIssues: on };
  let alsoSave: Awaited<ReturnType<RepositoryRows["saving"]>>;
  try {
    alsoSave = await rows.saving({ workspaceId, repository: name, values });
  } catch (error) {
    return (error as Error).message;
  }
  await db.transaction(function* (q) {
    const read = yield* readScopedPluginSettingsSteps(q, target, [name]);
    const expectedRevision = read!.rows[0]!.revision;
    yield* saveScopedPluginSettingsSteps(q, { ...target, id: name, expectedRevision }, values);
    yield* alsoSave(q);
  });
  return "saved";
}

test("routing pins the signing App, rejects changed installations and rechecks queued events", async () => {
  const { db, close } = await tempStore();
  const { intake } = await wireSources(db, {
    issueSources: [createFakeIssueSource()],
    now: () => Date.now(),
  });
  const workspaceId = "w";
  try {
    await seed(
      db,
      (q) => q.orm.insert(q.t.workspace).values({ id: "damaged", name: "Damaged", createdAt: 0 }),
      (q) =>
        q.orm.insert(q.t.workspace).values({ id: workspaceId, name: "Workspace", createdAt: 1 }),
      (q) =>
        q.orm.insert(q.t.workspaceGithubConnection).values({
          workspaceId,
          installationId: "8",
          secretId: "fake",
          repositories: JSON.stringify([repository, "demo/api"]),
        }),
    );
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const installation = {
      app_id: 9,
      id: 8,
      suspended_at: null,
      events: ["issues"],
      permissions: { issues: "write" },
    };
    let second = false;
    const account = async (ws: string, r: string) =>
      (ws === workspaceId && (r === repository || r === "demo/api")) ||
      (second && ws === "other" && r === "demo/api")
        ? {
            app: {
              appId: "9",
              installationId: "8",
              privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
            },
            generation: 0,
            webhookSecret: secret,
          }
        : null;
    const github = createGitHubIssueCalls({
      tokenProvider: fakeTokens,
      client: {
        async request({ path: url }) {
          if (url === "/repos/demo/api")
            return { status: 200, body: { id: 56, full_name: "demo/api", has_issues: true } };
          if (url === root + "/installation" || url === "/repos/demo/api/installation")
            return { status: 200, body: installation };
          if (url === root) return { status: 200, body: { ...repo, has_issues: true } };
          throw new Error("Unexpected request");
        },
      },
    });
    const routes = createGitHubIssueRoutes(db, intake, account, github, tracker, async () => true);
    const turn = (ws: string, name: string, on: boolean) =>
      takeIssues(db, routes.rows, ws, name, on);
    const unconnected = expect.stringContaining("can't use this repository's connection");
    expect(await turn("other", repository, true)).toEqual(unconnected);
    expect(await turn(workspaceId, "demo/other", true)).toEqual(unconnected);
    installation.app_id = 12;
    expect(await turn(workspaceId, repository, true)).toEqual(unconnected);
    installation.app_id = 9;
    installation.id = 7;
    expect(await turn(workspaceId, repository, true)).toEqual(unconnected);
    installation.id = 8;
    installation.events = [];
    expect(await turn(workspaceId, repository, true)).toBe(
      "The GitHub App has to be subscribed to Issues events.",
    );
    installation.events = ["issues"];
    expect(await turn(workspaceId, repository, true)).toBe("saved");
    expect(await turn(workspaceId, "demo/api", true)).toBe("saved");
    expect(await replaceSetting(db, "github-issues.v2:damaged", null, "{")).toBe(true);
    await routes.start();
    expect(intake.instances()).toHaveLength(2);
    const send = async (key: string, body: unknown) => {
      const eventRequest = delivery(body, key);
      return postGitHubWebhook(
        new Request("https://example.test/webhooks/github", {
          method: "POST",
          headers: eventRequest.headers,
          body: eventRequest.body,
        }),
        [secret, "another-key"],
        { issues: routes.receive, accept: async () => {} },
      );
    };
    const current = {
      ...event,
      action: "edited",
      issue: { ...issue, updated_at: new Date().toISOString() },
    };
    expect((await send("another-key", current)).status).toBe(401);
    const events = () => db.run((q) => q.all(q.orm.select().from(q.t.issueProviderEvent)));
    expect(await events()).toHaveLength(0);
    installation.id = 7;
    expect((await send(secret, current)).status).toBe(200);
    await intake.drain();
    expect(await events()).toMatchObject([{ outcome: "refused" }]);
    installation.id = 8;
    const next = {
      ...current,
      issue: { ...current.issue, updated_at: new Date(Date.now() + 1000).toISOString() },
    };
    expect((await send(secret, next)).status).toBe(200);
    await intake.drain();
    expect((await events()).map((row) => row.outcome).sort()).toEqual(["handled", "refused"]);
    expect(
      (await send(secret, { ...next, repository: { id: 56, full_name: "demo/api" } })).status,
    ).toBe(200);
    await intake.drain();
    expect(
      (await events())
        .filter((row) => row.outcome === "handled")
        .map((row) => row.externalId)
        .sort(),
    ).toEqual(["demo/api#7", "demo/tools#7"]);
    expect(await turn(workspaceId, repository, false)).toBe("saved");
    expect((await send(secret, current)).status).toBe(503);
    second = true;
    await seed(db, (q) =>
      q.orm.insert(q.t.workspace).values({ id: "other", name: "Other", createdAt: 1 }),
    );
    expect(await turn("other", "demo/api", true)).toBe("saved");
    const another = await wireSources(db, { issueSources: [createFakeIssueSource()] });
    try {
      const silent = createGitHubIssueCalls({
        client: {
          async request() {
            throw new Error("No API request expected");
          },
        },
      });
      const ambiguous = createGitHubIssueRoutes(
        db,
        another.intake,
        async () => ({
          generation: 0,
          webhookSecret: secret,
          app: { appId: "9", installationId: "8", privateKeyPem: "" },
        }),
        silent,
        tracker,
        async () => true,
      );
      await ambiguous.start();
      expect(another.intake.instances()).toHaveLength(0);
      const result = await ambiguous.receive(
        { installation: { id: 8 }, repository: { id: 56 } },
        new Request("https://example.test/webhooks/github"),
      );
      expect(result?.status).toBe(403);
    } finally {
      await another.intake.stop();
    }
  } finally {
    await intake.stop();
    await close();
  }
}, 30000);

test("repositories connected before go on with the installed package, each on its own", async () => {
  const { db, close } = await tempStore();
  const ids: Record<string, number> = { [repository]: 55, "demo/api": 56 };
  const names = Object.keys(ids);
  const issueNow = (name: string) => ({
    ...issue,
    id: ids[name],
    updated_at: new Date().toISOString(),
  });
  const cover = (covered: string[]) =>
    seed(db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({ repositories: JSON.stringify(covered) }),
    );
  await seed(
    db,
    (q) => q.orm.insert(q.t.workspace).values({ id: "w", name: "Demo", createdAt: 0 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "u", name: "Sam", githubId: 42, email: "sam@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        ...{ workspaceId: "w", userId: "u", role: "admin", active: 1 },
        ...{ source: "invite", checkedAt: 0 },
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values(names.map((name) => ({ workspaceId: "w", repository: name, teamId: "team" }))),
    (q) =>
      q.orm
        .insert(q.t.workspaceGithubConnection)
        .values({ workspaceId: "w", installationId: "8", secretId: "fake", repositories: "[]" }),
  );
  await cover(names);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let tokens = 0;
  const writes: string[] = [];
  const github = createGitHubIssueCalls({
    tokenProvider: { mode: "app", tokenFor: async () => "fake" + ++tokens },
    client: {
      async request({ method, path: url }) {
        if (method !== "GET") writes.push(method + " " + url);
        const [, name = "", rest] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url) ?? [];
        const grants = { events: ["issues"], permissions: { issues: "write" } };
        const answers: Record<string, unknown> = {
          "": { id: ids[name], full_name: name, has_issues: true },
          "/installation": { app_id: 9, id: 8, suspended_at: null, ...grants },
          "/collaborators/alex/permission": { user: sender, permission: "write" },
          "/issues/7": issueNow(name),
          "/issues": { number: 100 },
        };
        if (rest?.startsWith("/issues?")) return { status: 200, body: [] };
        return { status: 200, body: url === "/user/42" ? sender : answers[rest!] };
      },
    },
  });
  async function boot(running: RepositoryTracker) {
    const starts: IssueStartRequest[] = [];
    const created: RepositoryTrackerOptions[] = [];
    const create = (options: RepositoryTrackerOptions) => {
      created.push(options);
      return running.create(options);
    };
    const { intake } = await wireSources(db, {
      issueSources: [createFakeIssueSource()],
      handlers: {
        async start(request) {
          starts.push(request);
          return { kind: "started" };
        },
      },
    });
    const app = { appId: "9", installationId: "8", privateKeyPem };
    const account = async () => ({ app, generation: 0, webhookSecret: secret });
    const routes = createGitHubIssueRoutes(
      db,
      intake,
      account,
      github,
      { ...running, create },
      async () => true,
    );
    async function send(name: string) {
      const data = { ...event, repository: { id: ids[name], full_name: name } };
      const { body, headers } = delivery({ ...data, issue: issueNow(name) });
      const request = new Request("https://example.test/", { method: "POST", headers, body });
      const response = await routes.receive(JSON.parse(body.toString()), request);
      await intake.drain();
      return response?.status;
    }
    return { routes, intake, starts, created, send };
  }
  const folder = tempHome();
  try {
    const before = await boot(githubIssuesTracker);
    for (const name of names)
      expect(await takeIssues(db, before.routes.rows, "w", name, true)).toBe("saved");
    expect(await db.run((q) => pluginInUseSteps(q, "issue-provider", "github-issues"))).toBe(true);
    await before.routes.start();
    expect(await before.send(repository)).toBe(200);
    expect(before.starts).toHaveLength(1);
    await before.intake.stop();

    await installPackagedPlugin(db, "github-issues");
    const options = {
      store: db,
      folder,
      off: false,
      githubPeople: true,
      codeHost: true,
    };
    const plugins = await startInstalledPlugins(options);
    expect(plugins.issueSources).toEqual([]);
    expect(plugins.repositoryTracker!.create).not.toBe(githubIssuesTracker.create);
    const after = await boot(plugins.repositoryTracker!);
    try {
      await after.routes.start();
      expect(after.intake.instances()).toEqual(before.intake.instances());
      expect(await after.routes.rows.list("w", names)).toEqual(
        names.map((name) => ({ repository: name })),
      );
      expect(await after.send(repository)).toBe(200);
      const { instance, owner } = before.starts[0]!;
      expect(owner).toEqual({ workspaceId: "w", userId: "u" });
      expect(after.starts).toMatchObject([{ instance, owner, repository }]);

      const { request } = after.created[0]!;
      const get = (url: string) =>
        request({ method: "GET", path: url, signal: AbortSignal.timeout(10_000) });
      expect((await get(path)).status).toBe(200);
      const minted = tokens;
      for (const url of [
        "/repos/demo/api/issues/7",
        "/repos/demo/tools-private/issues/7",
        root + "/%2e%2e/api/issues/7",
        root + "/..\\api/issues/7",
        root + "/issues/7/../../../api/issues/7",
        root + "/..%2Fapi/issues/7",
        root + "/pulls/7",
        root + "/issues?per_page=100#/../../api",
        root + "/issues",
        "/user/repos",
        ".example.test" + root,
      ])
        await expect(get(url)).rejects.toThrow("Paws refused a GitHub request outside demo/tools");
      const changing = { method: "GET" as const, path, signal: AbortSignal.timeout(10_000) };
      const asked = request(changing);
      changing.path = "/repos/demo/api/issues/7";
      expect((await asked).body).toMatchObject({ id: 55 });
      expect(tokens).toBe(minted + 1);
      const running = after.intake.provider(instance)!;
      await running.setStatus(before.starts[0]!.issue.externalId, "started");
      expect(writes).toEqual(["POST " + path + "/labels"]);
      const wanted = { id: "a", sourceId: externalId, title: "A", body: "", workUrl: null };
      expect(await running.create!(wanted)).toMatchObject({ key: "demo/tools#100" });
      expect(writes.at(-1)).toBe("POST " + root + "/issues");
      expect(await running.create!({ ...wanted, checkSince: 0 })).toEqual({ kind: "missing" });
      await cover(["demo/api"]);
      const spent = tokens;
      await expect(get(path)).rejects.toThrow("binding");
      expect(tokens).toBe(spent);
      expect(await after.send(repository)).toBe(503);
      expect(await after.send("demo/api")).toBe(200);
      expect(after.starts.map((s) => s.repository)).toEqual([repository, "demo/api"]);
    } finally {
      await after.intake.stop();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
    await close();
  }
}, 30000);

test.each([...sourceCases])("GitHub Issues keeps work in Paws for a %s", async (scenario) => {
  const { db, close } = await tempStore();
  const github = fake();
  const { intake, deliverIssueUpdate } = await wireSources(db, { issueProviders: [github] });
  try {
    const owner = { workspaceId: "workspace", userId: "ada" };
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspace).values({ id: owner.workspaceId, name: "Demo", createdAt: now }),
      (q) =>
        q.orm
          .insert(q.t.workspaceRepository)
          .values({ workspaceId: owner.workspaceId, repository, teamId: "team" }),
    );
    await followUpMember(db, "linear-ada");
    const brief = (await github.provider.load(externalId))!;
    const reference = { provider: github.definition.name, key: brief.key, externalId };
    expect(
      await startWorkFromIssue(db, {
        instance: github.instance,
        issue: reference,
        brief,
        owner,
        repository,
        eventKey: "label",
      }),
    ).toEqual({ kind: "started" });
    await checkSourceFollowUps(db, scenario, deliverIssueUpdate);
    expect(github.creates).toEqual([]);
    expect(github.comments).toHaveLength(1);
    expect(github.row.state).toBe("open");
  } finally {
    await intake.stop();
    await close();
  }
});
