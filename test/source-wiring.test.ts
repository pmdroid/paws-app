import { dashboardIssuePath } from "../src/dashboard-links";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../src/dashboard";
import {
  closesIssue,
  type ConnectionChangedEvent,
  type LinearCommand,
  type WorkBrief,
  publishedPullRequestBody,
} from "../src/core";
import {
  applyWorkItemEvent,
  resolveDashboardAliasSteps,
  getWorkItem,
  workStartForItemSteps,
  enqueueOutboxOnce,
  ISSUE_SOURCE_TARGET,
  OutboxDispatcher,
  recordConfirmedRemoteMerge,
  recordItemPullRequest,
  type Db,
} from "../src/db";
import { ISSUE_SOURCES_PATH } from "../src/issue-sources";
import { worktreeBranch, activityDetail, closeClosedIssueTasks } from "../src/loop";
import { ciBranch } from "../src/loop/sources";
import { createFakeIssueSource, type IssueSource } from "../src/plugins";
import { itemReadiness } from "../src/intake";
import { saveAndStartWork } from "../src/work-start";
import { projectLeadId } from "../src/scheduler";
import { sessionPageActs } from "../src/session-mirror";
import { createSourceWiring } from "../src/source-wiring";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const NAME = "fake-source";
const CALLBACK = `https://paws.example.test${ISSUE_SOURCES_PATH}/${NAME}/callback`;

let home: string;
let store: { db: Db; close(): Promise<void> };
let skew = 0;
let accessChanges: ConnectionChangedEvent[] = [];
let messages: { itemId: string; userId: string; body: string }[] = [];
let notify: (command: LinearCommand) => void;
let wiring: Awaited<ReturnType<typeof createSourceWiring>> | null;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paws-source-wiring-"));
  store = await tempStore();
  wiring = null;
  notify = () => {};
  skew = 0;
  accessChanges = [];
  messages = [];
});

afterEach(async () => {
  await wiring?.issueSources?.stop();
  await wiring?.issueIntake?.stop();
  await wiring?.sessionMirror.stop();
  await store.close();
  await rm(home, { recursive: true, force: true });
});

async function wire(issueSources?: readonly IssueSource[]) {
  wiring = await createSourceWiring({
    store: store.db,
    paths: { home, secretsDir: join(home, "secrets") },
    env: {},
    publicUrl: "https://paws.example.test/",
    runsJobs: true,
    acts: {
      ...sessionPageActs({
        db: store.db,
        send: () => null,
        submit: () => null,
        stop: () => null,
      }),
      message: async ({ itemId, person, body }) => {
        messages.push({ itemId, userId: person.userId, body });
        return { outcome: "applied" };
      },
    },
    closeIssue: async (closed) => {
      await closeClosedIssueTasks(store.db, closed, { notify });
    },
    connectionChanged: async (changed) => void accessChanges.push(changed),
    issueSources,
    now: () => Date.now() + skew,
    linearWebhooks: false,
    activityDetail,
    linearClient: async () => ({ clientId: null, clientSecret: null }),
  });
  return wiring;
}

async function connected() {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org-1", name: "One", createdAt: 1 }),
  );
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspaceUser).values({
      id: "admin",
      linearUserId: "linear-admin",
      name: "Admin",
      email: "admin@example.test",
    }),
  );
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "workspace",
      userId: "admin",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: Date.now(),
      revokedAt: null,
    }),
  );
  const source = createFakeIssueSource();
  const { issueIntake, issueSources, intakeWebhooks, sessionMirror } = await wire([source]);
  if (!issueIntake || !issueSources || !intakeWebhooks) throw new Error("Expected the wiring.");
  await issueSources.start();
  issueIntake.start();
  await sessionMirror.start();

  expect((await issueSources.saveSettings("workspace", NAME, { site: "acme" })).ok).toBe(true);
  source.grants.set("code", {
    account: { id: "acct", name: "Acme" },
    actor: { id: "actor-admin" },
    webhookSecret: "install-secret",
  });
  const started = await issueSources.connect("workspace", NAME, {
    userId: "admin",
    callbackUrl: CALLBACK,
  });
  if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
  const state = new URL(started.url).searchParams.get("state")!;
  expect(
    await issueSources.callback(NAME, {
      query: { state, code: "code" },
      callbackUrl: CALLBACK,
      userId: "admin",
    }),
  ).toEqual({ ok: true, workspaceId: "workspace", source: NAME });

  const remote = source.remote(NAME);
  remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
  remote.users.set("actor-admin", {
    id: "actor-admin",
    name: "Admin",
    email: "admin@example.test",
  });
  const items = () =>
    store.db.run((q) =>
      q.all(
        q.orm.select({ key: q.t.workItem.issueKey, state: q.t.workItem.state }).from(q.t.workItem),
      ),
    );
  return { issueIntake, issueSources, sessionMirror, intakeWebhooks, source, remote, items };
}

test("a connected source starts one work item through its webhook", async () => {
  const { issueIntake, intakeWebhooks, remote, items } = await connected();
  const event = remote.record({
    externalId: "iss-1",
    event: "start_requested",
    actorId: "actor-admin",
  });
  const send = () => intakeWebhooks.handleWebhook(NAME, remote.deliver([event]).request);
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(200);

  await waitFor(async () => (await items()).length > 0);
  await issueIntake.stop();
  expect((await items()).map((item) => item.key)).toEqual(["FAKE-1"]);
});

test("a connected source starts one work item through its catch-up poll", async () => {
  const { issueIntake, remote, items } = await connected();
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect((await items()).map((item) => item.key)).toEqual(["FAKE-1"]);
});

test.each(["web-412", "42.Tools_v2"])(
  "a source owns the branch key, address and closing line for %s",
  async (key) => {
    const { issueIntake, remote } = await connected();
    const externalId = "acme/web#412";
    remote.addIssue({ externalId, key, title: "Opaque key" });
    remote.record({ externalId, event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
    const start = await store.db.run((q) => workStartForItemSteps(q, "workspace", key));
    expect(start).not.toBeNull();
    const item = (await getWorkItem(store.db, start!.itemId))!;
    expect(await store.db.run((q) => resolveDashboardAliasSteps(q, "verdicts", key))).toBe(key);
    expect(item.issue?.externalId).toBe(externalId);
    expect(item.branchName).toBe("paws/" + key);
    expect(worktreeBranch(item)).toBe(item.branchName);
    expect(ciBranch(item)).toBe("paws-ci/" + key);
    expect(parseIssueDetailResponse(await createLiveStatusProvider(store.db).issue(key)).ok).toBe(
      true,
    );
    expect(dashboardIssuePath(item.key)).toBe("/dashboard/issues/" + key);
    expect(
      publishedPullRequestBody({ issue: item.key, closes: closesIssue(item), evidence: "Checked" }),
    ).toBe("Closes " + key + "\n\nChecked\n");
  },
);

test("an unsafe source key cannot start work", async () => {
  const { issueIntake, remote } = await connected();
  const externalId = "acme/web#413";
  remote.addIssue({ externalId, key: "../outside", title: "Unsafe key" });
  remote.record({ externalId, event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect(
    await store.db.run((q) => q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem))),
  ).toEqual([]);
});

async function blocked() {
  const sources = await connected();
  const { issueIntake, remote } = sources;
  remote.blockers.set("iss-1", ["iss-0"]);
  const start = async (externalId = "iss-1") => {
    remote.record({ externalId, event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  };
  const close = async (outcome: "completed" | "cancelled" = "completed") => {
    remote.record({ externalId: "iss-0", event: "issue_closed", outcome });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  };
  const hold = async (key = "FAKE-1") => {
    const rows = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    const item = rows.find((row) => row.issueKey === key);
    if (!item) throw new Error(`Expected work for ${key}.`);
    return itemReadiness(store.db, item.id, "start");
  };
  return { ...sources, start, close, hold };
}

async function delivering() {
  const sources = await connected();
  const { issueIntake, remote } = sources;
  const outbox = new OutboxDispatcher(
    store.db,
    { now: () => Date.now() + skew, mono: () => performance.now() },
    { claims: true, backoffBaseMs: 1 },
  );
  outbox.setHandler(async () => {});
  outbox.setTargetHandler(ISSUE_SOURCE_TARGET, (row, context) =>
    wiring!.deliverIssueUpdate(row, context),
  );
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  const itemId = item!.id;
  const flush = async () => {
    for (let pass = 0; pass < 40; pass += 1) {
      skew += 60 * 60_000;
      await outbox.tick();
      await outbox.idle();
    }
  };
  const openPull = () =>
    recordItemPullRequest(store.db, {
      itemId,
      pullNumber: 7,
      pullUrl: "https://github.com/acme/web/pull/7",
      openedAt: 1,
    });
  const merge = async () => {
    await recordConfirmedRemoteMerge(store.db, {
      itemId,
      repositoryOwner: "acme",
      repositoryName: "web",
      pullNumber: 7,
      pullUrl: "https://github.com/acme/web/pull/7",
      mergeSha: "a".repeat(40),
      confirmedAt: 2,
    });
    await applyWorkItemEvent(store.db, itemId, "dispatched", {});
    await applyWorkItemEvent(store.db, itemId, "closeout_accepted", {});
    await applyWorkItemEvent(store.db, itemId, "merge_accepted", {});
  };
  return { ...sources, itemId, flush, openPull, merge };
}

test("an issue shows its session, pull request and statuses in order, once each", async () => {
  const { remote, itemId, flush, openPull, merge } = await delivering();
  const calls: string[] = [];
  for (const name of ["postSessionLink", "linkPullRequest", "setStatus"] as const) {
    const call = remote[name].bind(remote) as (...args: unknown[]) => Promise<void>;
    (remote[name] as unknown) = async (...args: unknown[]) => {
      const detail = args[1] as string | { state?: string };
      calls.push(typeof detail === "string" ? detail : (detail.state ?? "session"));
      await call(...args);
    };
  }
  await flush();
  await openPull();
  await openPull();
  await merge();
  await flush();
  expect(calls).toEqual(["session", "started", "open", "in_review", "merged", "done"]);
  expect(remote.sessionLinks[0]!.url).toBe(`https://paws.example.test/dashboard/issues/${itemId}`);
});

test("a source that refuses an update never holds the work or the updates after it", async () => {
  const { remote, flush, openPull, merge, items } = await delivering();
  remote.failures.set(
    "postSessionLink",
    Array.from({ length: 10 }, () => new Error("The source is down")),
  );
  await openPull();
  await merge();
  expect((await items())[0]!.state).toBe("merged");
  await flush();
  expect(remote.sessionLinks).toEqual([]);
  expect(remote.statuses.map((entry) => entry.status)).toEqual(["started", "in_review", "done"]);
});

test("updates wait while a connected source has no plugin, and arrive once it runs again", async () => {
  const { source, issueSources, issueIntake, sessionMirror, flush, openPull, merge } =
    await delivering();
  await flush();
  await issueSources.stop();
  await issueIntake.stop();
  await sessionMirror.stop();
  const without = await wire([]);
  await without.issueSources.start();
  await openPull();
  await merge();
  await flush();
  expect(await without.issueSources.health("workspace")).toMatchObject([
    { source: NAME, ok: false, detail: expect.stringContaining("Its issues wait.") },
  ]);
  const remotes = source.remotes;
  const again = await wire([createFakeIssueSource({ remotes })]);
  await again.issueSources.start();
  await flush();
  expect(remotes.get(NAME)!.statuses.map((entry) => entry.status)).toEqual([
    "started",
    "in_review",
    "done",
  ]);
});

test("an issue closed in its source keeps the status it has there", async () => {
  const { remote, issueIntake, flush, items } = await delivering();
  await flush();
  remote.record({ externalId: "iss-1", event: "issue_closed", outcome: "completed" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  await flush();
  expect((await items())[0]!.state).toBe("cancelled");
  expect(remote.statuses.map((entry) => entry.status)).toEqual(["started"]);
});

test("work no source plugin started sends its source nothing", async () => {
  await connected();
  const saved = await saveAndStartWork(store.db, {
    actor: { workspaceId: "workspace", userId: "admin" },
    title: "Old path",
    brief: "Old path",
    mode: "code",
    source: { provider: "linear", externalId: "lin-1", key: "PAS-1" },
    idempotencyKey: "old-path",
  });
  expect(saved.ok).toBe(true);
  const queued = await store.db.run((q) => q.all(q.orm.select().from(q.t.outbox)));
  expect(queued.filter((row) => row.target === ISSUE_SOURCE_TARGET)).toEqual([]);
});

for (const outcome of ["completed", "cancelled"] as const)
  test(`work waits for a blocker Paws has never seen, until it is ${outcome}`, async () => {
    const { start, close, hold } = await blocked();
    await start();
    expect(await hold()).toBe("blocked");
    await close(outcome);
    expect(await hold()).toBeNull();
  });

test("a restart still releases waiting work when its blocker closes", async () => {
  const { start, hold, source, remote, issueIntake, issueSources, sessionMirror } = await blocked();
  await start();
  await issueSources.stop();
  await issueIntake.stop();
  await sessionMirror.stop();
  const again = await wire([source]);
  await again.issueSources!.start();
  expect(await hold()).toBe("blocked");
  remote.record({ externalId: "iss-0", event: "issue_closed", outcome: "completed" });
  await again.issueIntake!.pollOnce(NAME);
  await again.issueIntake!.drain();
  expect(await hold()).toBeNull();
});

async function changing() {
  const sources = await blocked();
  const { issueIntake, remote, start } = sources;
  remote.blockers.set("iss-1", []);
  await start();
  const change = async () => {
    remote.record({ externalId: "iss-1", event: "issue_changed" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  };
  const item = async () => {
    const [row] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    return { ...row!, text: (row!.brief as WorkBrief).issue!.description };
  };
  const edit = (description: string) =>
    remote.addIssue({
      externalId: "iss-1",
      key: "FAKE-1",
      title: "New title",
      description,
      project: { id: "p-2", name: "Next" },
      labels: ["urgent"],
    });
  return { ...sources, change, item, edit };
}

test("a changed issue holds waiting work for a new blocker and releases it again", async () => {
  const { remote, change, hold, edit, item } = await changing();
  expect(await hold()).toBeNull();
  remote.blockers.set("iss-1", ["iss-0"]);
  await change();
  expect(await hold()).toBe("blocked");
  edit("## Done\n- Keep ties");
  await change();
  expect(await hold()).toBe("blocked");
  expect((await item()).acceptanceSnapshot?.scenarios).toEqual([
    { id: "scenario-1", text: "Keep ties" },
  ]);
  remote.blockers.set("iss-1", []);
  await change();
  expect(await hold()).toBeNull();
});

test("a changed issue replaces the text of work no agent has run on", async () => {
  const { change, item, edit } = await changing();
  edit("New text");
  await change();
  expect(await item()).toMatchObject({
    title: "New title",
    text: "New text",
    projectId: "p-2",
    labels: ["urgent"],
    state: "queued",
  });
});

test("a changed issue leaves the text of started work alone", async () => {
  const { change, item, edit } = await changing();
  edit("## Done\n- Keep ties");
  await change();
  const before = await item();
  await seed(store.db, (q) =>
    q.orm.insert(q.t.run).values({
      id: "run-1",
      itemId: before.id,
      kind: "initial",
      agent: "codex",
      status: "ended",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  edit("New text");
  await change();
  expect(await item()).toMatchObject({
    acceptanceSnapshot: before.acceptanceSnapshot,
    title: before.title,
    text: before.text,
    projectId: "p-2",
    labels: ["urgent"],
  });
});

for (const path of ["webhook", "poll"] as const)
  test(`a source that removes Paws starts nothing more and says why, by ${path}`, async () => {
    const { issueIntake, issueSources, intakeWebhooks, source, remote, items } = await connected();
    remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
    const running = await items();
    expect(running).toHaveLength(1);

    remote.addIssue({ externalId: "iss-2", key: "FAKE-2", title: "Later" });
    const removed = remote.recordConnectionChange("revoked", { occurredAtMs: Date.now() + 1000 });
    const start = remote.record({
      externalId: "iss-2",
      event: "start_requested",
      actorId: "actor-admin",
    });
    const send = () =>
      intakeWebhooks.handleWebhook(
        NAME,
        remote.deliver([start], { connectionChanges: [removed] }).request,
      );
    if (path === "poll") await issueIntake.pollOnce(NAME);
    else expect((await send()).status).toBe(200);
    await issueIntake.drain();

    expect(await items()).toEqual(running);
    expect(accessChanges).toEqual([
      { kind: "connection_changed", source: NAME, change: "revoked" },
    ]);
    const problem = "Fake source removed Paws. Disconnect and connect Fake source again.";
    expect((await issueSources.list("workspace"))[0]).toMatchObject({
      state: "connected",
      problem,
    });
    expect((await send()).status).toBe(503);

    await wiring!.issueSources!.stop();
    await issueIntake.stop();
    await wiring!.sessionMirror.stop();
    const restarted = await wire([source]);
    await restarted.issueSources!.start();
    expect((await restarted.issueSources!.list("workspace"))[0]!.problem).toBe(problem);
  });

test("a late removal from before the current connection changes nothing", async () => {
  const { issueIntake, issueSources, remote, items } = await connected();
  remote.recordConnectionChange("revoked", { occurredAtMs: Date.now() - 60_000 });
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect(await items()).toHaveLength(1);
  expect((await issueSources.list("workspace"))[0]!.problem).toBeNull();
});

test("a notification reads its issue again, and changed access needs no issue", async () => {
  const { issueIntake, remote, item, edit } = await changing();
  edit("New text");
  remote.recordConnectionChange("access_changed");
  remote.recordConnectionChange("notification", {
    externalId: "iss-1",
    occurredAtMs: Date.now() + 1000,
  });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect((await item()).text).toBe("New text");
  expect(accessChanges.map(({ change }) => change)).toEqual(["access_changed", "notification"]);
});

test("a changed issue without open work isn't read", async () => {
  const { issueIntake, remote } = await connected();
  remote.failures.set("load", [new Error("Paws read the issue")]);
  remote.record({ externalId: "iss-1", event: "issue_changed" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect(remote.failures.get("load")).toHaveLength(1);
});

test("a failed reload keeps the stored values and is tried again", async () => {
  const { issueIntake, remote, change, item, edit } = await changing();
  const before = await item();
  edit("New text");
  remote.failures.set("load", [new Error("The source is down")]);
  await change();
  expect((await item()).text).toBe(before.text);
  skew += 60 * 60_000;
  await issueIntake.drain();
  expect((await item()).text).toBe("New text");
});

test("a blocker that closes while the start is saved doesn't hold the work", async () => {
  const { start, hold, remote, intakeWebhooks } = await blocked();
  const load = remote.dependencies!.bind(remote);
  remote.dependencies = async (externalId) => {
    const open = await load(externalId);
    const closed = remote.record({
      externalId: "iss-0",
      event: "issue_closed",
      outcome: "completed",
    });
    const sent = await intakeWebhooks.handleWebhook(NAME, remote.deliver([closed]).request);
    expect(sent.status).toBe(200);
    return open;
  };
  await start();
  expect(await hold()).toBeNull();
});

test("a failed blocker read is retried and starts nothing until it works", async () => {
  const { start, hold, remote, issueIntake, items } = await blocked();
  remote.failures.set("dependencies", [new Error("The source is down")]);
  await start();
  expect(await items()).toEqual([]);
  skew = 60_000;
  await issueIntake.drain();
  expect(await hold()).toBe("blocked");
});

test("an issue with more than 100 open blockers is refused, not started unblocked", async () => {
  const { start, remote, items } = await blocked();
  remote.blockers.set(
    "iss-1",
    Array.from({ length: 101 }, (_, index) => `other-${index}`),
  );
  await start();
  expect(await items()).toEqual([]);
});

test("another workspace's work on the same issue id doesn't release a blocker", async () => {
  const { start, hold } = await blocked();
  await start();
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "other", linearOrganizationId: "org-2", name: "Two", createdAt: 1 }),
  );
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "other",
      userId: "admin",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: Date.now(),
      revokedAt: null,
    }),
  );
  const finish = async (workspaceId: string) => {
    const saved = await saveAndStartWork(store.db, {
      actor: { workspaceId, userId: "admin" },
      title: "Blocker",
      brief: "Blocker",
      mode: "code",
      source: { provider: "fake-source", externalId: "iss-0", key: "FAKE-0" },
      idempotencyKey: `blocker:${workspaceId}`,
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    await seed(store.db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, saved.item.id)),
    );
    await recordConfirmedRemoteMerge(store.db, {
      itemId: saved.item.id,
      repositoryOwner: "acme",
      repositoryName: "app",
      pullNumber: 7,
      pullUrl: "https://github.com/acme/app/pull/7",
      mergeSha: "b".repeat(40),
      confirmedAt: Date.now(),
    });
  };
  await finish("other");
  expect(await hold()).toBe("blocked");
  await finish("workspace");
  expect(await hold()).toBeNull();
});

async function startScoped(lead: { id: string; email: string } | null) {
  const { issueIntake, remote } = await connected();
  remote.addIssue({
    externalId: "iss-1",
    key: "FAKE-1",
    title: "Do it",
    team: { id: "team-1", name: "Core" },
    project: { id: "project-1", name: "Widgets" },
    labels: ["bug", "Bug", "x".repeat(201), ...Array.from({ length: 120 }, (_, i) => `l${i}`)],
    projectLead: "actor-lead",
  });
  if (lead) remote.users.set("actor-lead", { name: "Lead", ...lead });
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  if (!item) throw new Error("Expected started work.");
  return item;
}

test("a start keeps the issue's team, project and labels within the limits", async () => {
  const item = await startScoped({ id: "actor-lead", email: "admin@example.test" });
  expect(item).toMatchObject({
    teamId: "team-1",
    teamName: "Core",
    projectId: "project-1",
    projectName: "Widgets",
  });
  expect(item.labels).toHaveLength(100);
  expect(item.labels.slice(0, 2)).toEqual(["bug", "l0"]);
  expect(await projectLeadId(store.db, item.id)).toBe("linear-admin");
});

test("a project lead Paws doesn't know gets no say in the work", async () => {
  const item = await startScoped({ id: "actor-lead", email: "stranger@example.test" });
  expect(await projectLeadId(store.db, item.id)).toBeNull();
});

test("a project lead the source can't name doesn't stop the start", async () => {
  const item = await startScoped(null);
  expect(await projectLeadId(store.db, item.id)).toBeNull();
});

async function startedThenClosed(outcome: "completed" | "cancelled") {
  const sources = await connected();
  const { issueIntake, remote } = sources;
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  if (!item) throw new Error("Expected started work.");
  const close = async () => {
    remote.record({
      externalId: "iss-1",
      event: "issue_closed",
      outcome,
      occurredAtMs: Date.now() + 1_000,
    });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  };
  return { ...sources, itemId: item.id, close };
}

test("closing an issue cancels its queued work and tells the loop", async () => {
  const told: string[] = [];
  notify = (command) => told.push(`${command.type} ${command.itemId}`);
  const { items, itemId, close } = await startedThenClosed("completed");
  await close();
  expect(await items()).toEqual([{ key: "FAKE-1", state: "cancelled" }]);
  expect(told).toEqual([`cancel ${itemId}`]);
  await close();
  expect(told).toHaveLength(1);
});

test("closing an issue interrupts its running work", async () => {
  const told: string[] = [];
  notify = (command) => told.push(command.itemId);
  const { items, itemId, close } = await startedThenClosed("cancelled");
  await setState(itemId, "running");
  await close();
  expect(await items()).toEqual([{ key: "FAKE-1", state: "cancelled" }]);
  expect(told).toEqual([itemId]);
});

test("closing an issue completes work whose merge is confirmed as merged", async () => {
  const { items, itemId, close } = await startedThenClosed("completed");
  await setState(itemId, "merge_queue");
  await recordConfirmedRemoteMerge(store.db, {
    itemId,
    repositoryOwner: "acme",
    repositoryName: "app",
    pullNumber: 7,
    pullUrl: "https://github.com/acme/app/pull/7",
    mergeSha: "b".repeat(40),
    confirmedAt: Date.now(),
  });
  await close();
  expect(await items()).toEqual([{ key: "FAKE-1", state: "merged" }]);
});

test("a close the loop couldn't take is retried, not settled", async () => {
  let attached = false;
  notify = () => {
    if (!attached) throw new Error("The loop is not attached.");
  };
  const { issueIntake, items, close } = await startedThenClosed("completed");
  const settled = () =>
    store.db.run((q) =>
      q.all(
        q.orm
          .select({
            error: q.t.issueProviderEvent.lastError,
            handledAt: q.t.issueProviderEvent.handledAt,
          })
          .from(q.t.issueProviderEvent)
          .where(eq(q.t.issueProviderEvent.event, "issue_closed")),
      ),
    );
  await close();
  expect(await settled()).toEqual([{ error: "The loop is not attached.", handledAt: null }]);
  attached = true;
  skew = 60_000;
  await issueIntake.drain();
  expect((await settled())[0]?.handledAt).not.toBeNull();
  expect(await items()).toEqual([{ key: "FAKE-1", state: "cancelled" }]);
});

test("closing an issue leaves another workspace's issue with the same id alone", async () => {
  const { items, itemId, close } = await startedThenClosed("completed");
  await seed(
    store.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "other", linearOrganizationId: "org-2", name: "Two", createdAt: 1 }),
    (q) =>
      q.orm
        .update(q.t.workStart)
        .set({ workspaceId: "other" })
        .where(eq(q.t.workStart.itemId, itemId)),
  );
  const before = await items();
  await close();
  expect(await items()).toEqual(before);
});

function setState(itemId: string, state: string) {
  return seed(store.db, (q) =>
    q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, itemId)),
  );
}

test("a new Paws offers no source until its plugin is installed", async () => {
  const { issueSources, linearPath } = await wire();
  expect(await issueSources.list("workspace")).toEqual([]);
  expect(linearPath).toBeUndefined();
});

async function mirrored() {
  const sources = await connected();
  const { issueIntake, remote } = sources;
  remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  if (!item) throw new Error("Expected started work.");
  const says = (body: string) =>
    enqueueOutboxOnce(store.db, {
      target: "linear",
      op: "activity",
      orderingKey: item.id,
      idempotencyKey: `thought:${item.id}:${body}`,
      payload: { kind: "thought", body, itemId: item.id },
      now: Date.now(),
    });
  const shown = () =>
    remote.sessionMirror.deliveries.flatMap((event) =>
      event.kind === "thought" ? [event.body] : [],
    );
  return { ...sources, item, says, shown };
}

test("a source connected while Paws runs shows the session and brings a message back", async () => {
  const { intakeWebhooks, remote, item, says, shown } = await mirrored();
  await says("Reading the issue.");
  await waitFor(() => shown().length > 0);
  expect(shown()).toEqual(["Reading the issue."]);

  const said = (actorId: string, body: string) =>
    remote.recordSessionEvent({ sessionId: item.sessionId, actorId, kind: "message", body });
  const sessionEvents = [said("nobody", "Let me in."), said("actor-admin", "Use blue.")];
  const { request } = remote.deliver([], { sessionEvents });
  expect((await intakeWebhooks.handleWebhook(NAME, request)).status).toBe(200);
  await waitFor(() => messages.length > 0);
  expect(messages).toEqual([{ itemId: item.id, userId: "admin", body: "Use blue." }]);
});

test("a disconnected source gets no more of the session, and the work goes on", async () => {
  const { issueSources, sessionMirror, items, says, shown } = await mirrored();
  await issueSources.disconnect("workspace", NAME);
  await says("Still working.");
  await sessionMirror.deliver();
  expect(shown()).toEqual([]);
  expect((await items()).map((entry) => entry.state)).toEqual(["queued"]);
});

test("a restart delivers what was stored for a connected source once", async () => {
  const { issueSources, issueIntake, sessionMirror, source, says, shown } = await mirrored();
  await issueSources.stop();
  await issueIntake.stop();
  await sessionMirror.stop();
  await says("Stored while Paws was down.");
  const again = await wire([createFakeIssueSource({ remotes: source.remotes })]);
  await again.issueSources!.start();
  await again.sessionMirror.start();
  await waitFor(() => shown().length > 0);
  await again.sessionMirror.deliver();
  expect(shown()).toEqual(["Stored while Paws was down."]);
});

test("an install mirrors only the work of its own workspace", async () => {
  const { sessionMirror, item, remote, says, shown } = await mirrored();
  await seed(
    store.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "other", linearOrganizationId: "org-2", name: "Two", createdAt: 1 }),
    (q) =>
      q.orm
        .update(q.t.workStart)
        .set({ workspaceId: "other" })
        .where(eq(q.t.workStart.itemId, item.id)),
  );
  await says("Private to the other workspace.");
  await sessionMirror.deliver();
  expect(shown()).toEqual([]);
  await sessionMirror.receive(NAME, [
    remote.recordSessionEvent({
      sessionId: item.sessionId,
      actorId: "actor-admin",
      kind: "message",
      body: "Use blue.",
    }),
  ]);
  await sessionMirror.apply();
  expect(messages).toEqual([]);
});

test("plugin parent groups three children and waits for them while the second waits for the first", async () => {
  const { issueIntake, remote } = await connected();
  const parent = { ...remote.issues.get("iss-1")!, openChildIds: ["a", "b", "c"] };
  remote.issues.set("iss-1", parent);
  for (const externalId of parent.openChildIds)
    remote.addIssue({ externalId, key: "FAKE-" + externalId, title: externalId });
  remote.blockers.set("b", ["a"]);
  const start = async (externalId: string) => {
    remote.record({ externalId, event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  };
  await start("iss-1");
  const rows = () => store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  const all = await rows();
  expect(all).toHaveLength(4);
  const item = (externalId: string) => all.find((row) => row.issueExternalId === externalId)!;
  for (const [position, child] of parent.openChildIds.entries())
    expect(item(child)).toMatchObject({ parentItemId: item("iss-1").id, position });
  const hold = (id: string) => itemReadiness(store.db, item(id).id, "start");
  expect(await hold("a")).toBeNull();
  expect(await hold("b")).toBe("blocked");
  expect(await hold("c")).toBeNull();
  expect(await hold("iss-1")).toBe("blocked");
  await start("iss-1");
  expect(await rows()).toHaveLength(4);
  remote.record({ externalId: "a", event: "issue_closed", outcome: "completed" });
  await issueIntake.pollOnce(NAME);
  await issueIntake.drain();
  expect(await hold("b")).toBeNull();
  expect(await hold("iss-1")).toBe("blocked");
});

test.each(["limit", "different team", "cycle", "late refusal"])(
  "no partial plugin group on %s",
  async (failure) => {
    const { issueIntake, remote, items } = await connected();
    const openChildIds =
      failure === "limit" ? Array.from({ length: 26 }, (_, i) => String(i)) : ["a", "b"];
    for (const externalId of openChildIds)
      remote.addIssue({
        externalId,
        key: "FAKE-" + externalId,
        title: externalId,
        team: {
          id: failure === "different team" && externalId === "b" ? "other" : "home",
          name: null,
        },
      });
    const parent = {
      ...remote.issues.get("iss-1")!,
      team: { id: "home", name: null },
      openChildIds,
    };
    remote.issues.set("iss-1", parent);
    if (failure === "cycle") {
      remote.blockers.set("a", ["b"]);
      remote.blockers.set("b", ["a"]);
    }
    if (failure === "late refusal")
      remote.blockers.set(
        "b",
        Array.from({ length: 101 }, (_, i) => String(i)),
      );
    remote.record({ externalId: "iss-1", event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
    expect(await items()).toEqual([]);
  },
);

test("a delegated child is reused when its parent starts and on later delivery", async () => {
  const { issueIntake, remote, items } = await connected();
  const parent = { ...remote.issues.get("iss-1")!, openChildIds: ["a"] };
  remote.issues.set("iss-1", parent);
  remote.addIssue({ externalId: "a", key: "FAKE-A", title: "Child" });
  for (const externalId of ["a", "iss-1", "a"]) {
    remote.record({ externalId, event: "start_requested", actorId: "actor-admin" });
    await issueIntake.pollOnce(NAME);
    await issueIntake.drain();
  }
  expect((await items()).map((x) => x.key).sort()).toEqual(["FAKE-1", "FAKE-A"]);
});
