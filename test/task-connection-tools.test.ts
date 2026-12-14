import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { RunAgentOptions } from "../src/acp";
import { openConnections } from "../src/connections";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  blockerReadRunsSteps,
  carryConnectionReadsSteps,
  connectionReadsSteps,
  enqueueOutboxOnceSteps,
  getWorkItem,
  recordItemPullRequestSteps,
  savePullRequestTextSteps,
  type Db,
} from "../src/db";
import {
  PullRequestWithheldError,
  createFakeMergeQueue,
  openPullRequest,
  updatePullRequestText,
  type GitHubClient,
} from "../src/github";
import { createFakeTracker } from "../src/linear";
import { openToolGrants, type GrantDestination } from "../src/tool-grants";
import { openToolRegistry, type RegistryTool } from "../src/tool-registry";
import { validHostToolDefinitions } from "./host-tool-definitions";
import { insertWorkItemSteps, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { connectionToolsFor, readsPublishable } from "../src/loop/connection-tools";
import { Orchestrator } from "../src/loop/orchestrator";
import { guardGitHubPublication } from "../src/loop/publication";
import { finishOpenedSessions } from "../src/loop/session-done";

const SECRET = "sk-SENTINEL-task-connection-tools";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const repository = { owner: "acme", repo: "widgets", remoteUrl: "https://example.com/acme.git" };

async function world() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "w1", linearOrganizationId: "org-1", name: "Acme", createdAt: 0 }),
    );
    for (const id of ["maya", "leo"]) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id, linearUserId: `lin-${id}`, name: id, email: `${id}@acme.test` }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "w1",
          userId: id,
          role: "member",
          source: "linear",
          active: 1,
          checkedAt: 0,
        }),
      );
    }
    yield* q.exec(
      q.orm
        .insert(q.t.linearSession)
        .values({ sessionId: "s1", organizationId: "org-1", createdAt: 0 }),
    );
    yield* insertWorkItemSteps(q, "item");
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ state: "running", sessionKey: "s1", ownerUserId: "maya", currentRunId: "run-1" })
        .where(eq(q.t.workItem.id, "item")),
    );
  });
  const flag = { on: true };
  const enabled = async () => flag.on;
  const home = mkdtempSync(join(tmpdir(), "paws-task-tools-"));
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const connection = await connections.connect(
    { workspaceId: "w1", memberId: null },
    {
      provider: "sentry",
      identityKind: "provider_key",
      endpoint: "https://sentry.example/api",
      secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
      actorId: null,
    },
  );
  const state = { calls: 0, during: async () => {} };
  const tool: RegistryTool = {
    operation: "sentry.get_issue",
    description: "Reads one Sentry issue.",
    inputSchema: {
      type: "object",
      properties: { issue: { type: "string" } },
      required: ["issue"],
      additionalProperties: false,
    },
    resource: (args) => (typeof args.issue === "string" ? args.issue : null),
    origin: "https://sentry.example",
    fields: ["id", "title"],
    async invoke({ args, credential }) {
      state.calls++;
      await state.during();
      const token = credential.kind === "secret" ? credential.accessToken : "";
      return { id: args.issue, title: `Checkout timeouts ${token}`, email: "maya@acme.test" };
    },
  };
  const registry = openToolRegistry({
    grants,
    connections,
    enabled,
    sources: [{ id: "sentry", tools: () => [tool] }],
  });
  const grant = (destination: GrantDestination) =>
    grants.grant("w1", {
      connectionId: connection.id,
      destination,
      operation: "sentry.get_issue",
      resource: "PAWS-1",
      modelProvider: "runner",
    });
  const clock = { now: 1_000 };
  const bind = (surface: "planning" | "code", runId = "run-1") =>
    connectionToolsFor({
      tools: { registry, grants, enabled },
      store: db,
      itemId: "item",
      runId,
      surface,
      taken: ["list_repositories"],
      now: () => clock.now,
      lifetimeMs: 60_000,
    });
  const setItem = (values: Partial<{ ownerUserId: string | null; currentRunId: string }>) =>
    db.run((q) =>
      q.exec(q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, "item"))),
    );
  return { db, home, flag, enabled, grants, registry, grant, bind, setItem, clock, state };
}

const ask = { issue: "PAWS-1" };

test("a connector granted for planning is offered to planning and not to code", async () => {
  const w = await world();
  await w.grant("planning");
  const planning = await w.bind("planning");
  expect(planning?.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect(validHostToolDefinitions(planning!.definitions)).toBe(true);
  const answer = await planning!.call("sentry_get_issue", ask);
  expect(answer.isError).toBeUndefined();
  expect(JSON.parse(answer.text)).toEqual({ id: "PAWS-1", title: "Checkout timeouts [redacted]" });
  expect(planning!.dependencies()).toHaveLength(1);
  expect(await w.bind("code")).toBeUndefined();
});

test("a connector granted for code is offered to code and not to planning", async () => {
  const w = await world();
  await w.grant("code");
  const code = await w.bind("code");
  expect((await code!.call("sentry_get_issue", ask)).isError).toBeUndefined();
  expect(await w.bind("planning")).toBeUndefined();
});

test("the runner gets no key: definitions and answers carry no secret", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  const answer = await code.call("sentry_get_issue", ask);
  expect(JSON.stringify(code.definitions)).not.toContain(SECRET);
  expect(answer.text).not.toContain(SECRET);
  expect(answer.text).not.toContain("maya@acme.test");
});

test("a changed owner, a stale run or an expired command stops the call before it runs", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  await w.setItem({ ownerUserId: "leo" });
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "This task changed owner or is no longer running.",
    isError: true,
  });
  await w.setItem({ ownerUserId: "maya", currentRunId: "run-2" });
  expect((await code.call("sentry_get_issue", ask)).isError).toBe(true);
  await w.setItem({ currentRunId: "run-1" });
  w.clock.now += 60_000;
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "These tools expired with this command.",
    isError: true,
  });
  expect(w.state.calls).toBe(0);
});

test("a revoked grant stops the next call, and a revocation during a call withholds its answer", async () => {
  const w = await world();
  const row = await w.grant("code");
  const code = (await w.bind("code"))!;
  w.state.during = async () => {
    await w.grants.revoke("w1", row.id);
  };
  expect(await code.call("sentry_get_issue", ask)).toEqual({
    text: "Paws withheld the answer because access to it changed.",
    isError: true,
  });
  expect(code.dependencies()).toEqual([]);
  expect((await code.call("sentry_get_issue", ask)).isError).toBe(true);
  expect(w.state.calls).toBe(1);
});

test("an item without an active owner gets no connection tools", async () => {
  const w = await world();
  await w.grant("code");
  await w.setItem({ ownerUserId: null });
  expect(await w.bind("code")).toBeUndefined();
  await w.setItem({ ownerUserId: "maya" });
  expect(await w.bind("code", "run-other")).toBeUndefined();
});

test("with the switch off no connection tools are offered", async () => {
  const w = await world();
  await w.grant("code");
  await w.grant("planning");
  w.flag.on = false;
  expect(await w.bind("code")).toBeUndefined();
  expect(await w.bind("planning")).toBeUndefined();
});

test("parallel calls run one at a time, so each releases only its own dependencies", async () => {
  const w = await world();
  await w.grant("code");
  const code = (await w.bind("code"))!;
  const seen = { inFlight: 0, most: 0 };
  w.state.during = async () => {
    seen.inFlight++;
    seen.most = Math.max(seen.most, seen.inFlight);
    await Promise.resolve();
    seen.inFlight--;
  };
  const answers = await Promise.all([
    code.call("sentry_get_issue", ask),
    code.call("sentry_get_issue", ask),
  ]);
  expect(answers.map((answer) => answer.isError)).toEqual([undefined, undefined]);
  expect(seen.most).toBe(1);
  expect(code.dependencies()).toHaveLength(2);
});

async function implementerTools(w: Awaited<ReturnType<typeof world>>, withTools: boolean) {
  await bindWorkItemRepository(w.db as Db, "item", repository);
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: w.db,
    jobs: new JobLoop(w.db, clock),
    outbox: new OutboxDispatcher(w.db, clock),
    clock,
    pawsRoot: w.home,
    tracker: createFakeTracker(),
    repositories: [repository],
    ...(withTools
      ? { connectionTools: { registry: w.registry, grants: w.grants, enabled: w.enabled } }
      : {}),
  }) as unknown as {
    shutdown(): Promise<void>;
    trustedRunInputs(
      item: unknown,
      input: Pick<RunAgentOptions, "role" | "runId" | "worktreePath" | "readOnly">,
    ): Promise<{ hostTools?: RunAgentOptions["hostTools"] }>;
  };
  const result = await orchestrator.trustedRunInputs((await getWorkItem(w.db, "item"))!, {
    role: "implementer",
    runId: "run-1",
    worktreePath: tmpdir(),
    readOnly: false,
  });
  await orchestrator.shutdown();
  return (result.hostTools?.definitions ?? []).map((tool) => tool.name);
}

test("a code turn adds granted tools after Paws' own, and nothing changes with the switch off", async () => {
  const w = await world();
  await w.grant("code");
  const before = await implementerTools(w, false);
  const after = await implementerTools(w, true);
  expect(after).toEqual([...before, "sentry_get_issue"]);
  w.flag.on = false;
  expect(await implementerTools(w, true)).toEqual(before);
});

type World = Awaited<ReturnType<typeof world>>;

function recorded(w: World) {
  const rechecks: unknown[] = [];
  const tools = {
    registry: w.registry,
    enabled: w.enabled,
    grants: {
      recheck: (...args: Parameters<World["grants"]["recheck"]>) => {
        rechecks.push(args[1]);
        return w.grants.recheck(...args);
      },
    },
  };
  const publishable =
    (runIds = ["run-1"]) =>
    () =>
      readsPublishable({ tools, store: w.db, itemId: "item", runIds });
  return { rechecks, tools, publishable };
}

function pulls(duringToken: () => Promise<void> = async () => {}) {
  const writes: string[] = [];
  const client: GitHubClient = {
    async request(request) {
      if (request.method !== "GET") writes.push(`${request.method} ${request.path}`);
      if (request.method === "POST")
        return { status: 201, body: { number: 7, html_url: "https://github.test/7", body: "" } };
      return { status: 200, body: {} };
    },
  };
  const tokenProvider = {
    mode: "token" as const,
    async tokenFor() {
      await duringToken();
      return "token";
    },
  };
  const target = { client, tokenProvider, owner: "acme", repo: "widgets" };
  return { writes, target };
}

async function writePullRequest(
  target: ReturnType<typeof pulls>["target"],
  publishable: () => Promise<boolean>,
) {
  await openPullRequest({ ...target, issue: "PAS-1", evidence: "Closeout: accepted", publishable });
  await updatePullRequestText({ ...target, number: 7, title: "PAS-1", body: "Body", publishable });
}

test("a run whose granted read stays valid opens its pull request and edits the body", async () => {
  const w = await world();
  await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  const r = recorded(w);
  const github = pulls();
  await writePullRequest(github.target, r.publishable());
  expect(github.writes).toEqual([
    "POST /repos/acme/widgets/pulls",
    "PATCH /repos/acme/widgets/pulls/7",
  ]);
  expect(r.rechecks).toHaveLength(2);
});

test("a grant revoked after the read, or while the write token is acquired, writes nothing", async () => {
  for (const when of ["after read", "during token"]) {
    const w = await world();
    const row = await w.grant("code");
    await (await w.bind("code"))!.call("sentry_get_issue", ask);
    if (when === "after read") await w.grants.revoke("w1", row.id);
    const github = pulls(async () => {
      await w.grants.revoke("w1", row.id);
    });
    const publishable = recorded(w).publishable();
    await expect(
      openPullRequest({ ...github.target, issue: "PAS-1", evidence: "x", publishable }),
    ).rejects.toBeInstanceOf(PullRequestWithheldError);
    await expect(
      updatePullRequestText({ ...github.target, number: 7, title: "t", body: "b", publishable }),
    ).rejects.toBeInstanceOf(PullRequestWithheldError);
    expect(github.writes).toEqual([]);
  }
});

test("a revocation while publication readiness is checked withholds the write", async () => {
  const w = await world();
  const row = await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  const github = pulls();
  const guarded = guardGitHubPublication({
    github: { appId: "", installationId: "", privateKeyPem: "", ...github.target },
    repository,
    signal: new AbortController().signal,
    onCleanupFailure: () => {},
    isCurrent: async () => true,
    assert: () => w.grants.revoke("w1", row.id).then(() => {}),
    publishable: recorded(w).publishable(),
  });
  const writes = [
    { method: "POST" as const, path: "/repos/acme/widgets/pulls" },
    { method: "PATCH" as const, path: "/repos/acme/widgets/pulls/7" },
  ];
  for (const request of writes)
    await expect(guarded.client.request({ ...request, token: "t" })).rejects.toBeInstanceOf(
      PullRequestWithheldError,
    );
  expect(github.writes).toEqual([]);
});

test("a withheld open names the pull request already open on the branch", async () => {
  const w = await world();
  const row = await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  await w.grants.revoke("w1", row.id);
  const client: GitHubClient = {
    request: async (request) =>
      request.path.includes("?head=")
        ? { status: 200, body: [{ number: 9 }] }
        : { status: 200, body: [] },
  };
  const target = { ...pulls().target, client };
  const publishable = recorded(w).publishable();
  const withheld = await openPullRequest({ ...target, issue: "PAS-1", evidence: "x", publishable })
    .then(() => null)
    .catch((error: unknown) => error);
  expect(withheld).toBeInstanceOf(PullRequestWithheldError);
  expect((withheld as PullRequestWithheldError).pullNumber).toBe(9);
});

test("with the switch off, a run with reads is not publishable and grants are not asked", async () => {
  const w = await world();
  await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  w.flag.on = false;
  const r = recorded(w);
  expect(await r.publishable()()).toBe(false);
  expect(r.rechecks).toEqual([]);
});

test("a run without reads writes as before and rechecks nothing", async () => {
  const w = await world();
  const r = recorded(w);
  const github = pulls();
  await writePullRequest(github.target, r.publishable());
  expect(github.writes).toHaveLength(2);
  expect(r.rechecks).toEqual([]);
});

test("a run that continues an earlier run's output carries its reads; an unrelated run doesn't", async () => {
  const w = await world();
  const row = await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  await w.db.run((q) => carryConnectionReadsSteps(q, "run-1", "run-2"));
  await w.grants.revoke("w1", row.id);
  const r = recorded(w);
  expect(await r.publishable(["run-2"])()).toBe(false);
  expect(await r.publishable(["run-3"])()).toBe(true);
  expect(r.rechecks).toHaveLength(1);
});

function orchestratorFor(w: World, client: GitHubClient) {
  const clock = new FakeClock(1_000);
  return new Orchestrator({
    store: w.db,
    jobs: new JobLoop(w.db, clock),
    outbox: new OutboxDispatcher(w.db, clock),
    clock,
    pawsRoot: w.home,
    tracker: createFakeTracker(),
    repositories: [repository],
    connectionTools: { registry: w.registry, grants: w.grants, enabled: w.enabled },
    githubForRepository: () => ({
      appId: "",
      installationId: "",
      privateKeyPem: "",
      client,
      tokenProvider: { mode: "token", tokenFor: async () => "token" },
    }),
  });
}

test("a withheld pull request in GitHub's merge queue leaves it before Paws asks", async () => {
  const w = await world();
  await bindWorkItemRepository(w.db as Db, "item", repository);
  await w.db.run((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, "item")),
    ),
  );
  const queue = createFakeMergeQueue();
  queue.move(7, 1, "QUEUED");
  let outage = 2;
  const client: GitHubClient = {
    request: async (request) =>
      outage-- > 0
        ? { status: 502, body: {} }
        : ((await queue.respond(request)) ?? { status: 404, body: {} }),
  };
  const orchestrator = orchestratorFor(w, client) as unknown as {
    shutdown(): Promise<void>;
    askWithheldPullRequest(item: unknown, repo: unknown, pull: number): Promise<{ kind: string }>;
  };
  const item = await getWorkItem(w.db, "item");
  expect(await orchestrator.askWithheldPullRequest(item, repository, 7)).toEqual({ kind: "asked" });
  await orchestrator.shutdown();
  expect(queue.calls).toContain("dequeue");
  expect(queue.isQueued(7)).toBe(false);
  expect((await getWorkItem(w.db, "item"))?.state).toBe("awaiting_input");
});

test("an agent's edit of a withheld pull request writes nothing, leaves the queue and asks", async () => {
  const w = await world();
  const row = await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  await w.grants.revoke("w1", row.id);
  await bindWorkItemRepository(w.db as Db, "item", repository);
  await w.db.run((q) =>
    recordItemPullRequestSteps(q, {
      itemId: "item",
      pullNumber: 7,
      pullUrl: "https://github.test/7",
      openedAt: 1,
    }),
  );
  await w.db.run((q) =>
    savePullRequestTextSteps(q, "item", { title: "Old", body: "Old", evidence: "" }, 1),
  );
  const queue = createFakeMergeQueue();
  queue.move(7, 1, "QUEUED");
  const writes: string[] = [];
  const client: GitHubClient = {
    request: async (request) => {
      const queued = await queue.respond(request);
      if (queued) return queued;
      if (request.method !== "GET") writes.push(`${request.method} ${request.path}`);
      return { status: 200, body: { title: "Old", body: "Old", state: "open" } };
    },
  };
  const orchestrator = orchestratorFor(w, client) as unknown as {
    shutdown(): Promise<void>;
    pullRequestHook(
      item: unknown,
      runId: string,
    ): { update(draft: { title: string; body: string }): Promise<void> };
  };
  const item = await getWorkItem(w.db, "item");
  await expect(
    orchestrator.pullRequestHook(item, "run-1").update({ title: "New", body: "New" }),
  ).rejects.toThrow("Paws asked the team");
  await orchestrator.shutdown();
  expect(writes).toEqual([]);
  expect(queue.calls).toContain("dequeue");
  const questions = await w.db.run((q) =>
    q.all(q.orm.select().from(q.t.question).where(eq(q.t.question.itemId, "item"))),
  );
  expect(questions).toHaveLength(1);
});

const SAVED = "Saved summary: checkout timeouts in PAWS-1";
const WITHHELD = "Paws withheld this result because a Connections grant it used changed";

async function responseWorld(withRead = true, state = "merge_queue") {
  const w = await world();
  const row = await w.grant("code");
  if (withRead) await (await w.bind("code"))!.call("sentry_get_issue", ask);
  await w.setItem({ currentRunId: "run-1" });
  await w.db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "item"))),
  );
  const r = recorded(w);
  const clock = new FakeClock(1_000);
  const tracker = createFakeTracker();
  const outbox = new OutboxDispatcher(w.db, clock);
  const orchestrator = new Orchestrator({
    store: w.db,
    jobs: new JobLoop(w.db, clock),
    outbox,
    clock,
    pawsRoot: w.home,
    tracker,
    connectionTools: r.tools,
  });
  cleanup.unshift(() => orchestrator.shutdown());
  const enqueue = (key: string, kind: "response" | "thought", readRunIds?: string[]) =>
    w.db.run((q) =>
      enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "activity",
        orderingKey: "s1",
        delivery: "ordered",
        idempotencyKey: key,
        payload: {
          sessionId: "s1",
          itemId: "item",
          issueId: "issue-1",
          kind,
          body: SAVED,
          ...(readRunIds ? { readRunIds } : {}),
        },
        now: clock.now(),
      }),
    );
  const drain = async () => {
    for (let round = 0; round < 5; round++) {
      while ((await outbox.tick()).length > 0) await outbox.idle();
      clock.advance(10 * 60_000);
    }
  };
  const bodies = () => tracker.progress.map((update) => update.body);
  const revoke = () => w.grants.revoke("w1", row.id).then(() => {});
  return { w, r, tracker, enqueue, drain, bodies, revoke };
}

function failOnce(tracker: ReturnType<typeof createFakeTracker>, before: () => Promise<void>) {
  const post = tracker.postProgress.bind(tracker);
  let failed = false;
  tracker.postProgress = async (update, options) => {
    if (!failed) {
      failed = true;
      await before();
      throw new Error("Linear is down");
    }
    return post(update, options);
  };
}

test("a response from a run whose grant stays valid posts its body, first time and on retry", async () => {
  for (const retry of [false, true]) {
    const t = await responseWorld();
    if (retry) failOnce(t.tracker, async () => {});
    await t.enqueue("pull-request-ready:item:0", "response", ["run-1"]);
    await t.drain();
    expect(t.bodies()).toEqual([SAVED]);
    expect(t.r.rechecks).toHaveLength(retry ? 2 : 1);
    expect(t.tracker.questions).toEqual([]);
  }
});

test("a grant revoked before the first post or before a retry posts the withheld body and asks", async () => {
  for (const when of ["first", "retry"]) {
    const t = await responseWorld();
    if (when === "first") await t.revoke();
    else failOnce(t.tracker, t.revoke);
    await t.enqueue("pull-request-ready:item:0", "response", ["run-1"]);
    await t.drain();
    expect(t.bodies()).toHaveLength(1);
    expect(t.bodies()[0]).toStartWith(WITHHELD);
    expect(t.bodies().join("\n")).not.toContain(SAVED);
    expect(t.tracker.questions).toHaveLength(1);
    expect((await getWorkItem(t.w.db, "item"))?.state).toBe("awaiting_input");
  }
});

test("a grant revoked before deferred completion posts the withheld body, not the saved one", async () => {
  const t = await responseWorld();
  await t.enqueue("pull-request-opened:item:0", "thought", ["run-1"]);
  await t.drain();
  expect(t.bodies()).toEqual([SAVED]);
  await t.revoke();
  await finishOpenedSessions(t.w.db, {
    now: () => 2_000,
    readPull: async () => null,
    readPullCi: async () => ({ state: "unknown", checks: [] }) as never,
  });
  await t.drain();
  expect(t.bodies()).toHaveLength(2);
  expect(t.bodies()[1]).toStartWith(WITHHELD);
  expect(t.bodies()[1]).not.toContain(SAVED);
  expect(t.tracker.questions).toHaveLength(1);
});

test("a response from runs without reads posts unchanged and rechecks nothing", async () => {
  for (const readRunIds of [undefined, []]) {
    const t = await responseWorld(false);
    await t.enqueue("pull-request-ready:item:0", "response", readRunIds);
    await t.drain();
    expect(t.bodies()).toEqual([SAVED]);
    expect(t.r.rechecks).toEqual([]);
  }
});

test("a response saved before rows named their runs rechecks every run of the item", async () => {
  const t = await responseWorld();
  await t.revoke();
  await t.enqueue("pull-request-ready:item:0", "response");
  await t.drain();
  expect(t.bodies()).toHaveLength(1);
  expect(t.bodies()[0]).toStartWith(WITHHELD);
});

test("a grant revoked while the tracker reconciles is caught by the recheck before the activity is created", async () => {
  const t = await responseWorld(true, "verifying");
  const post = t.tracker.postProgress.bind(t.tracker);
  t.tracker.postProgress = async (update, options) => {
    if (update.body === SAVED) await t.revoke();
    if (options?.isCurrent && !(await options.isCurrent())) throw new Error("superseded");
    return post(update, options);
  };
  await t.enqueue("pull-request-ready:item:0", "response", ["run-1"]);
  await t.drain();
  expect(t.bodies()).toHaveLength(1);
  expect(t.bodies()[0]).toStartWith(WITHHELD);
  expect(t.tracker.questions).toHaveLength(1);
  expect((await getWorkItem(t.w.db, "item"))?.state).toBe("awaiting_input");
});

test("a dependent gets a blocker's result while its read is valid, and not after revocation", async () => {
  const w = await world();
  const row = await w.grant("code");
  await (await w.bind("code"))!.call("sentry_get_issue", ask);
  await w.db.run(function* (q) {
    yield* insertWorkItemSteps(q, "next");
    const { workItem } = q.t;
    yield* q.exec(
      q.orm
        .update(workItem)
        .set({ delegationId: "delegation-item" })
        .where(eq(workItem.id, "next")),
    );
    yield* q.exec(q.orm.update(workItem).set({ state: "merged" }).where(eq(workItem.id, "item")));
    yield* q.exec(
      q.orm.insert(q.t.run).values({
        ...{ id: "run-1", itemId: "item", kind: "implement", agent: "codex", status: "ended" },
        ...{ checkpoint: { resultBody: "Timeouts come from PAWS-1." }, createdAt: 0, updatedAt: 0 },
      }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.taskBlock)
        .values({ blockerLinearIssueId: "issue-item", blockedLinearIssueId: "issue-next" }),
    );
  });
  expect(await w.db.run((q) => blockerReadRunsSteps(q))).toEqual([
    { itemId: "item", runId: "run-1" },
  ]);
  const orchestrator = orchestratorFor(w, pulls().target.client);
  const inherited = (orchestrator as unknown as { handoffReads: Map<string, string[]> })
    .handoffReads;
  expect(await orchestrator.dependencyHandoff("next")).toContain(
    "item: Timeouts come from PAWS-1.",
  );
  expect(inherited.get("next")).toEqual(["run-1"]);
  await w.db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.run).values({
        ...{ id: "run-next", itemId: "next", kind: "implement", agent: "codex", status: "active" },
        ...{ createdAt: 1, updatedAt: 1 },
      }),
    );
    yield* carryConnectionReadsSteps(q, "run-1", "run-next", "next");
  });
  expect(await w.db.run((q) => connectionReadsSteps(q, "next", ["run-next"]))).toHaveLength(1);
  await w.grants.revoke("w1", row.id);
  const withheld = await orchestrator.dependencyHandoff("next");
  expect(inherited.get("next")).toEqual([]);
  const handoffs: string[] = [];
  const started = orchestrator as unknown as {
    dependencyHandoff(id: string): Promise<string | undefined>;
    executeQueued(job: { queue: string; payload: unknown }): Promise<void>;
  };
  started.dependencyHandoff = async (id) => {
    handoffs.push(id);
    throw new Error("rebuilt");
  };
  const saved = { itemId: "next", handoff: "item: Timeouts come from PAWS-1." };
  await expect(started.executeQueued({ queue: "item.start", payload: saved })).rejects.toThrow(
    "rebuilt",
  );
  const requeued = { queue: "run.resume", payload: { ...saved, dependencyHandoff: true } };
  await expect(started.executeQueued(requeued)).rejects.toThrow("rebuilt");
  await orchestrator.shutdown();
  expect(handoffs).toEqual(["next", "next"]);
  expect(withheld).toContain("item: Paws withheld this result");
  expect(withheld).not.toContain("PAWS-1");
});
