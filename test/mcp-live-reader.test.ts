import { saveAndStartSplitChildrenSteps, saveFollowUpsSteps } from "../src/follow-ups";
import { memberSessionIds } from "../src/session-controls";
import { saveWork, startWork, startWorkFromIssue } from "../src/work-start";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { WorkSummarySchema } from "../packages/plugin-mcp-access/src/contract";
import { isOver, type WorkItemState } from "../src/core";
import {
  bindWorkItemRepository,
  recordItemFiledIssueSteps,
  webhookItemScopeSteps,
  workspaceReachesItemSteps,
  workspaceSessionIds,
  proposalVisibleSteps,
  openSourceIssueWorkSteps,
  saveSourceIssueScopeSteps,
  getWorkItem,
  followUpAccessibleSteps,
  createAgentAccount,
  enqueueOutbox,
  insertQueuedItem,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createMember, repositoryOf, type RuntimeReadScope } from "../src/outside-requests";
import { createLiveRuntimeReader } from "../src/outside-requests";
import { seed } from "./pglite-fixtures";
import { walkTo, WORK_PLACES } from "./place-work";
import { tempStore } from "./pglite";

const NOW = 1_800_000_000_000;
const CLIENT = "fixture";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

const scope = (overrides: Partial<RuntimeReadScope> = {}): RuntimeReadScope => ({
  workspaceId: "ws",
  userId: "member",
  grantId: "grant-1",
  clientId: "mcp-client",
  repositories: ["acme/app"],
  sessions: null,
  ...overrides,
});

async function member(db: Db, userId: string, teamIds: string[]): Promise<void> {
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId,
    role: "member",
    active: true,
    teamIds,
    now: NOW,
  });
}

/* Security: `member` is on team-a (session s-mine); `other` is on team-b (session s-other). PAS-1 is in acme/app with pull request 7, PAS-2 in acme/secret, PAS-3 is another team's work in acme/app, PAS-4 has no repository yet. */
async function workspace(): Promise<Db> {
  const { db, close } = await tempStore();
  closes.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Acme", createdAt: 0 }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values(
        ["app", "secret"].map((repo) => ({
          repository: `acme/${repo}`,
          owner: "acme",
          repo,
          remoteUrl: `https://github.com/acme/${repo}.git`,
          defaultBranch: "main",
          refreshedAt: 0,
        })),
      ),
  );
  for (const id of ["member", "other"])
    await putWorkspaceUser(db, { id, linearUserId: id, name: id, email: `${id}@acme.test` });
  await member(db, "member", ["team-a"]);
  await member(db, "other", ["team-b"]);
  await seed(db, (q) =>
    q.orm.insert(q.t.linearSession).values(
      [
        ["s-mine", "team-a"],
        ["s-other", "team-b"],
      ].map(([sessionId, teamId]) => ({
        sessionId: sessionId!,
        organizationId: "org",
        oauthClientId: CLIENT,
        appUserId: "app",
        teamId: teamId!,
        installationObservedAt: 1,
        createdAt: 0,
      })),
    ),
  );
  const items = [
    ["PAS-1", "s-mine", "app", "Visible task"],
    ["PAS-2", "s-mine", "secret", "Secret repository task"],
    ["PAS-3", "s-other", "app", "Other team's task"],
    ["PAS-4", "s-mine", null, "Unbound task"],
  ] as const;
  for (const [index, [id, sessionKey, repo, title]] of items.entries()) {
    await insertQueuedItem(db, { id, title, sessionKey, now: NOW - 10_000 + index });
    if (repo !== null)
      await bindWorkItemRepository(db, id, {
        owner: "acme",
        repo,
        remoteUrl: `https://github.com/acme/${repo}.git`,
      });
  }
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: "s-mine",
    idempotencyKey: "PAS-1:pr:7",
    payload: {
      sessionId: "s-mine",
      kind: "response",
      body: "Opened https://github.com/acme/app/pull/7.",
    },
    now: NOW - 5_000,
  });
  return db;
}

function reader(db: Db, clientId: string | null = CLIENT) {
  return createLiveRuntimeReader({
    store: db,
    linearClientId: async () => clientId,
    now: () => new Date(NOW),
    env: {},
  });
}

const ids = async (read: ReturnType<typeof reader>, within: RuntimeReadScope) =>
  (await read.listWork(within)).items.map((item) => item.id);

test("a member sees in-scope work with its repository and pull request", async () => {
  const db = await workspace();
  const read = reader(db);
  const list = await read.listWork(scope());
  expect(list.items.map((item) => item.id)).toEqual(["PAS-1"]);
  const [item] = list.items;
  expect(item!.title).toBe("Visible task");
  expect(repositoryOf(item!)).toBe("acme/app");
  expect(item!.pr?.url).toBe("https://github.com/acme/app/pull/7");
  const detail = await read.getWork(scope(), "PAS-1");
  expect(detail?.issue.id).toBe("PAS-1");
  expect(detail?.issue.title).toBe("Visible task");
  expect(Array.isArray(detail?.verdicts)).toBe(true);
  expect(Array.isArray(detail?.followUps)).toBe(true);
});

/* Invariant: What an outside reader hears for each old word, and whether Paws can tell what the work does. */
const HEARS: Record<WorkItemState, [life: string, reason: string | null, means: string]> = {
  planning: ["waiting", "start", "not_started"],
  proposed: ["waiting", "start", "not_started"],
  queued: ["open", null, "waiting"],
  running: ["open", null, "unknown"],
  recovering: ["open", null, "unknown"],
  verifying: ["open", null, "unknown"],
  merge_queue: ["open", null, "waiting"],
  awaiting_input: ["waiting", "answer", "person"],
  paused: ["waiting", "resume", "paused"],
  failed: ["waiting", "retry", "failed"],
  manual: ["waiting", "retry", "failed"],
  completed: ["done", "finished", "done"],
  merged: ["done", "merged", "done"],
  cancelled: ["cancelled", null, "cancelled"],
};

test("work says its life, its reason and its step wherever it is, and never an old word", async () => {
  const db = await workspace();
  const { work } = createMember(scope(), {
    reader: reader(db),
    takeWrite: () => ({ allowed: true }),
    now: () => new Date(NOW),
  });
  const old = /"(planning|proposed|queued|recovering|verifying|merge_queue|awaiting_input|manual)"/;
  for (const { state, step } of WORK_PLACES) {
    await seed(db, (q) =>
      q.orm
        .update(q.t.workflowRun)
        .set({ closed: null, state: "running", endedAt: null })
        .where(eq(q.t.workflowRun.itemId, "PAS-1")),
    );
    await walkTo(db, "PAS-1", state, step);
    const [life, reason, means] = HEARS[state];
    const list = await work.list({ state: "all" });
    const got = await work.get("PAS-1");
    if ("refused" in list || "refused" in got) throw new Error("refused");
    for (const one of [...list.items, got.work]) {
      const { engine, status } = WorkSummarySchema.parse(one);
      const said = { state: engine.state, reason: engine.reason, step: engine.step };
      expect<unknown[]>([state, step, said]).toEqual([
        state,
        step,
        { state: life, reason, step: said.step },
      ]);
      // Why: Work that ended is at no step any more.
      expect<unknown[]>([state, step, said.step]).toEqual([
        state,
        step,
        isOver({ state }) ? null : step,
      ]);
      // Why: Nothing runs in this test, so Paws has no sign of an agent or of checks.
      expect<unknown[]>([state, step, status.means]).toEqual([state, step, means]);
      // Why: The other old words also name a reason, an outcome or a check.
      expect(JSON.stringify(one)).not.toMatch(old);
    }
  }
}, 60_000);

test("work in a repository outside the scope is not listed and reads as missing", async () => {
  const db = await workspace();
  const read = reader(db);
  expect(await ids(read, scope())).not.toContain("PAS-2");
  expect(await read.getWork(scope(), "PAS-2")).toBeNull();
  expect(await read.getWork(scope(), "PAS-404")).toBeNull();
  const wider = scope({ repositories: ["acme/app", "acme/secret"] });
  expect((await ids(read, wider)).sort()).toEqual(["PAS-1", "PAS-2"]);
  expect((await read.getWork(wider, "PAS-2"))?.issue.id).toBe("PAS-2");
});

test("work with no bound repository is hidden", async () => {
  const db = await workspace();
  const read = reader(db);
  const wider = scope({ repositories: ["acme/app", "acme/secret"] });
  expect(await ids(read, wider)).not.toContain("PAS-4");
  expect(await read.getWork(wider, "PAS-4")).toBeNull();
});

test("work outside the member's sessions is hidden, and a membership change applies at once", async () => {
  const db = await workspace();
  const read = reader(db);
  expect(await ids(read, scope())).not.toContain("PAS-3");
  expect(await read.getWork(scope(), "PAS-3")).toBeNull();
  expect(await ids(read, scope({ userId: "other" }))).toEqual(["PAS-3"]);
  expect(await ids(read, scope({ sessions: ["s-other"] }))).toEqual([]);
  expect(await ids(read, scope({ sessions: ["s-mine"] }))).toEqual(["PAS-1"]);

  await member(db, "member", []);
  expect(await ids(read, scope())).toEqual([]);
  expect(await read.getWork(scope(), "PAS-1")).toBeNull();
});

test("an empty repository scope or a missing Linear app hides everything", async () => {
  const db = await workspace();
  const empty = scope({ repositories: [] });
  expect(await ids(reader(db), empty)).toEqual([]);
  expect(await reader(db).getWork(empty, "PAS-1")).toBeNull();
  expect(await ids(reader(db, null), scope())).toEqual([]);
  expect(await reader(db, null).getWork(scope(), "PAS-1")).toBeNull();
});

test("capacity counts issue VMs but no personal runner, which takes no new work, and names no work", async () => {
  const db = await workspace();
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values([
        {
          id: "r-mine",
          workspaceId: "ws",
          ownerUserId: "member",
          name: "members-laptop",
          status: "active",
          createdAt: 0,
          lastSeenAt: NOW - 1_000,
        },
        {
          id: "r-mine-off",
          workspaceId: "ws",
          ownerUserId: "member",
          name: "members-old-box",
          status: "active",
          createdAt: 0,
          lastSeenAt: NOW - 3_600_000,
        },
        {
          id: "r-shared",
          workspaceId: "ws",
          ownerUserId: "other",
          name: "shared-vm",
          status: "active",
          createdAt: 0,
          lastSeenAt: NOW - 2_000,
          isolation: "issue_vm",
        },
        {
          id: "r-theirs",
          workspaceId: "ws",
          ownerUserId: "other",
          name: "others-private-box",
          status: "active",
          createdAt: 0,
          lastSeenAt: NOW - 1_000,
        },
      ]),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "r-mine", capacity: 2 }),
  );
  await createAgentAccount(db, {
    workspaceId: "ws",
    ownerUserId: "member",
    agent: "claude",
    now: NOW,
  });
  await createAgentAccount(db, {
    workspaceId: "ws",
    ownerUserId: "other",
    agent: "codex",
    now: NOW,
  });

  const facts = await reader(db).capacity(scope());
  expect(facts.runners).toEqual({ online: 1, total: 1 });
  expect(facts.slots).toEqual({ used: 0, total: 1 });
  expect(facts.accounts).toEqual([{ agent: "claude", state: "needs_sign_in", resetsAt: null }]);
  expect(facts.observedAt).toBe(new Date(NOW - 2_000).toISOString());
  const text = JSON.stringify(facts);
  for (const secret of [
    "PAS-",
    "task",
    "r-mine",
    "r-shared",
    "members-laptop",
    "shared-vm",
    "others-private-box",
    "Member's Claude",
    "Other's Codex",
    "s-mine",
  ])
    expect(text).not.toContain(secret);
});

test("capacity excludes ownerless workspace API keys even when no personal account exists", async () => {
  const db = await workspace();
  await seed(db, (q) =>
    q.orm.insert(q.t.agentAccount).values({
      id: "workspace-key",
      workspaceId: "ws",
      ownerUserId: null,
      agent: "codex",
      auth: "api_key",
      label: "Workspace API key",
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
  expect((await reader(db).capacity(scope())).accounts).toEqual([]);
});

test("private Linear follow-ups follow live team access, including nested and started work", async () => {
  await checkPrivacy("session");
});

test("Linear plugin follow-ups follow team access and fail closed if the team is unknown", async () => {
  await checkPrivacy("plugin");
});

async function checkPrivacy(path: "session" | "plugin") {
  const db = await workspace();
  const actor = { workspaceId: "ws", userId: "other" };
  const read = reader(db);
  async function follow(parent: string) {
    const saved = await saveWork(db, {
      actor,
      title: "Private " + parent,
      brief: "Private steps",
      repository: "acme/app",
      idempotencyKey: "plan:" + parent,
      now: NOW,
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    await db.transaction((q) =>
      recordItemFiledIssueSteps(q, {
        itemId: parent,
        sourceRef: saved.item.id,
        sourceKind: "item",
        identifier: saved.item.key,
        title: saved.item.title,
        url: null,
        started: false,
        runId: null,
        filedAt: NOW,
      }),
    );
    return saved.item;
  }
  let id = "PAS-3";
  if (path === "plugin") {
    const instance = "linear-plugin";
    const issue = { provider: "linear", externalId: "private", key: "PAS-5" };
    const brief = {
      key: issue.key,
      title: "Private parent",
      description: null,
      team: { id: "team-b", name: null },
    };
    const request = {
      instance,
      issue,
      brief,
      eventKey: "start",
      repository: "acme/app",
      owner: actor,
    };
    expect(await startWorkFromIssue(db, request, { now: () => NOW })).toEqual({
      kind: "started",
    });
    const [work] = await db.run((q) =>
      openSourceIssueWorkSteps(q, { instance, externalId: issue.externalId }),
    );
    id = work!.itemId;
  }
  const plugin = path === "plugin" ? await getWorkItem(db, id) : null;
  const child = await follow(id);
  const grandchild = await follow(child.id);
  for (const item of [child, grandchild]) {
    expect(
      await db.run((q) =>
        webhookItemScopeSteps(q, {
          id: item.id,
          sessionKey: null,
          linearIssueId: null,
          projectId: null,
        }),
      ),
    ).toBeNull();
  }
  async function check(userId: string, allowed: boolean) {
    const principal = { workspaceId: "ws", userId };
    const sessionIds = await workspaceSessionIds(db, "ws", userId, CLIENT);
    const list = await ids(read, scope({ userId }));
    if (plugin) {
      expect(sessionIds.includes("item:" + id)).toBe(allowed);
      expect(
        await db.run((q) =>
          workspaceReachesItemSteps(q, plugin, { workspaceId: "ws", sessionIds }),
        ),
      ).toBe(allowed);
      expect(await db.run((q) => followUpAccessibleSteps(q, plugin.id, principal))).toBe(allowed);
      expect(await db.run((q) => proposalVisibleSteps(q, plugin.id, sessionIds))).toBe(allowed);
    }
    for (const item of [child, grandchild]) {
      expect(sessionIds.includes("item:" + item.id)).toBe(allowed);
      expect((await memberSessionIds(db, item, principal)).includes("item:" + item.id)).toBe(
        allowed,
      );
      expect(
        await db.run((q) => workspaceReachesItemSteps(q, item, { workspaceId: "ws", sessionIds })),
      ).toBe(allowed);
      expect(await db.run((q) => followUpAccessibleSteps(q, item.id, principal))).toBe(allowed);
      expect(await db.run((q) => proposalVisibleSteps(q, item.id, sessionIds))).toBe(allowed);
      expect(list.includes(item.key)).toBe(allowed);
      expect((await read.getWork(scope({ userId }), item.key)) !== null).toBe(allowed);
    }
  }
  await check("other", true);
  await check("member", false);
  const started = await startWork(db, { actor, itemId: child.id, now: NOW + 1 });
  expect(started.ok).toBe(true);
  await check("other", true);
  await check("member", false);
  await member(db, "other", ["team-a"]);
  await check("other", false);
  if (plugin) {
    await db.transaction((q) =>
      saveSourceIssueScopeSteps(q, id, { team: null, project: null, labels: [] }),
    );
    await member(db, "other", ["team-b"]);
    await check("other", false);
  }
}

test("the private team hides started split parts and filed findings after revocation", async () => {
  const db = await workspace();
  const read = reader(db);
  const actor = { workspaceId: "ws", userId: "other" };
  const common = {
    originItemId: "PAS-3",
    now: NOW,
    drafts: [
      {
        title: "Add private widgets",
        description: "Handle the private team.",
        acceptanceCriteria: ["Handled."],
        blockedBy: [],
      },
    ],
  };
  const saved = await db.transaction(function* (q) {
    const parts = yield* saveAndStartSplitChildrenSteps(q, {
      ...common,
      actor,
      splitId: "private",
      repository: "acme/app",
    });
    const findings = yield* saveFollowUpsSteps(q, {
      ...common,
      actor,
      key: "finding:private",
      kind: "finding",
    });
    return [parts, findings];
  });
  const check = async (userId: string, allowed: boolean) => {
    for (const result of saved) {
      if (!result.ok) throw new Error(result.refusal.message);
      const [work] = result.items;
      const grant = { userId, workspaceId: "ws" };
      expect(await db.run((q) => followUpAccessibleSteps(q, work!.id, grant))).toBe(allowed);
      expect((await read.getWork(scope({ userId }), work!.identifier)) !== null).toBe(allowed);
    }
  };
  await check("other", true);
  await check("member", false);
  await member(db, "other", ["team-a"]);
  await check("other", false);
});
