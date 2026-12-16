import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { pawsPaths } from "../src/config";
import {
  advanceLinearSessionGeneration,
  changeLinearTeamAccess,
  getLinearTaskDelegation,
  getWorkItem,
  openPawsStore,
  putWorkspaceUser,
  recordLinearInstallation,
  revokeLinearInstallation,
  syncSteps,
} from "../src/db";
import { intakeDelegatedIssue } from "../src/intake";
import {
  createFakeLinearAccessReads,
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  createLinearIssueLifecycle,
  LinearRateLimitError,
  parseAgentEvent,
} from "../src/linear";
import { LinearTaskAccess, stopUndelegatedIssue } from "../src/loop";
import { migratedHome } from "./helpers";

const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
async function fixture(child = false, actorId: string | null = "human") {
  const pgliteDir = pawsPaths(await migratedHome()).pgliteDir;
  const database = await openPawsStore({ url: null, pgliteDir });
  databases.push(database);
  const db = database.store;
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Request",
      description: null,
      subIssues: child
        ? [{ linearIssueId: "child", identifier: "ENG-2", title: "Child", description: null }]
        : [],
    },
  ]);
  const task = await intakeDelegatedIssue(db, tracker, { linearIssueId: "parent" });
  if (!task.ok) throw new Error("Unexpected cycle");
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "parent-team",
    observedAtMs: 1,
  });
  const ownerId =
    actorId === null
      ? null
      : await putWorkspaceUser(db, {
          id: `user-${actorId}`,
          linearUserId: actorId,
          name: actorId,
          email: `${actorId}@example.invalid`,
        });
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ sessionKey: "session", ownerUserId: ownerId })
        .where(eq(q.t.workItem.delegationId, task.delegation.id)),
    ),
  );
  const access = createFakeLinearAccessReads({
    installation: scope,
    sessions: [{ ...scope, sessionId: "session", issueId: "parent", teamId: "parent-team" }],
    teams: ["parent-team", "child-team"],
  });
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "parent",
    teamId: "parent-team",
    assigneeId: "human-assignee",
    delegateId: null,
    stateType: "unstarted",
  });
  lifecycle.issues.set("child", {
    id: "child",
    teamId: "child-team",
    assigneeId: "other-human",
    delegateId: null,
    stateType: "unstarted",
  });
  const stopped: string[] = [];
  const clock = { now: 10 };
  const gate = new LinearTaskAccess(db, {
    access: access.adapter,
    lifecycle,
    oauthClientId: "client",
    appUserId: null,
    stopSession: (_q, id) =>
      syncSteps(() => {
        stopped.push(id);
      }),
    now: () => clock.now,
  });
  const item = (await getWorkItem(db, task.items[0]!.id))!;
  const reopen = async () => {
    databases.splice(databases.indexOf(database), 1);
    await database.close();
    const reopened = await openPawsStore({ url: null, pgliteDir });
    databases.push(reopened);
    return reopened.store;
  };
  return { db, reopen, task, item, access, lifecycle, stopped, gate, clock };
}

test("code preparation starts canonical parent and child while preserving human assignees", async () => {
  const f = await fixture(true);
  expect(await f.gate.prepare(f.item, new AbortController().signal)).toEqual(["child", "parent"]);
  expect(f.lifecycle.started.map((input) => input.issueId)).toEqual(["child", "parent"]);
  expect(f.lifecycle.issue.assigneeId).toBe("human-assignee");
  expect(f.lifecycle.issues.get("child")?.assigneeId).toBe("other-human");
  for (const issueId of ["child", "parent"])
    expect(await getLinearTaskDelegation(f.db, f.item.id, issueId)).toMatchObject({
      appUserId: "app",
      humanActorId: "human",
    });
});

test("noncode may read a completed issue while code preparation remains fenced", async () => {
  const f = await fixture();
  f.lifecycle.issue.stateType = "completed";
  await f.gate.assert(f.item, new AbortController().signal, { allowTerminalIssue: true });
  expect(f.lifecycle.started).toEqual([]);
  expect(f.stopped).toEqual([]);
  await expect(f.gate.prepare(f.item, new AbortController().signal)).rejects.toThrow("workflow");
  expect(f.lifecycle.started).toEqual([]);
  expect(f.stopped).toEqual(["session"]);
});

test("noncode on a completed issue still rejects removed team and delegation access", async () => {
  const f = await fixture();
  f.lifecycle.issue.stateType = "completed";
  f.lifecycle.issue.delegateId = "another-app";
  await expect(
    f.gate.assert(f.item, new AbortController().signal, { allowTerminalIssue: true }),
  ).rejects.toThrow("delegation");
  expect(f.lifecycle.started).toEqual([]);
  expect(f.stopped).toEqual(["session"]);
});

test("automation without a delegate does not change status or claim delegation", async () => {
  const f = await fixture(false, null);
  expect(await f.gate.prepare(f.item, new AbortController().signal)).toEqual([]);
  expect(f.lifecycle.issue.stateType).toBe("unstarted");
  expect(f.lifecycle.issue.delegateId).toBeNull();
  expect(await getLinearTaskDelegation(f.db, f.item.id, "parent")).toBeNull();
});

test("human reassignment keeps a delegated code task running but removal stops every child via its session", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  f.lifecycle.issue.assigneeId = "another-human";
  await f.gate.assert(f.item, new AbortController().signal);
  expect(f.stopped).toEqual([]);
  f.lifecycle.issue.delegateId = null;
  await expect(f.gate.prepare(f.item, new AbortController().signal)).rejects.toThrow("removed");
  expect(f.stopped).toEqual(["session"]);
  expect(f.lifecycle.started.map((input) => input.issueId)).toEqual(["child", "parent", "child"]);
  expect(f.lifecycle.issue.delegateId).toBeNull();
});

test.each(["unknown", "rejected"])(
  "an uncertain %s delegation attempt persists before mutation and cannot reclaim after restart",
  async (outcome) => {
    const f = await fixture();
    let mutations = 0;
    const issue = {
      id: "parent",
      team: { id: "parent-team" },
      state: { type: "started" },
      assignee: { id: "human-assignee" },
      delegate: null as { id: string } | null,
    };
    const lifecycle = createLinearIssueLifecycle({
      async query(query) {
        if (query.includes("IssueOwnership")) return { issue: structuredClone(issue) };
        if (query.includes("CodeTaskActor")) return { user: { id: "human", app: false } };
        if (query.includes("StartDelegatedIssue")) {
          mutations++;
          expect(await getLinearTaskDelegation(f.db, f.item.id, "parent")).toMatchObject({
            humanActorId: "human",
            teamId: "parent-team",
          });
          if (outcome === "unknown") {
            issue.delegate = { id: "app" };
            throw new Error("Connection lost after acceptance");
          }
          return { issueUpdate: { success: false } };
        }
        throw new Error("Unexpected query");
      },
    });
    const gate = new LinearTaskAccess(f.db, {
      access: f.access.adapter,
      lifecycle,
      oauthClientId: "client",
      appUserId: "app",
      stopSession: () => syncSteps(() => {}),
      now: () => 10,
    });
    await expect(gate.prepare(f.item, new AbortController().signal)).rejects.toThrow();
    issue.delegate = null;
    const reopened = await f.reopen();
    const recovered = new LinearTaskAccess(reopened, {
      access: f.access.adapter,
      lifecycle,
      oauthClientId: "client",
      appUserId: "app",
      stopSession: () => syncSteps(() => {}),
      now: () => 11,
    });
    await expect(recovered.prepare(f.item, new AbortController().signal)).rejects.toThrow(
      "removed",
    );
    expect(mutations).toBe(1);
    expect((await getLinearTaskDelegation(reopened, f.item.id, "parent"))?.humanActorId).toBe(
      "human",
    );
  },
);

test("child-team removal is checked durably even while authoritative reads still return accessible", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  await changeLinearTeamAccess(f.db, {
    ...scope,
    eventKey: "remove-child",
    createdAtMs: 20,
    canAccessAllPublicTeams: true,
    addedTeamIds: [],
    removedTeamIds: ["child-team"],
  });
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("removed");
  expect(f.stopped).toEqual(["session"]);
});

test("a public-team permission drop triggers fresh team access rather than assuming all teams were removed", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  await changeLinearTeamAccess(f.db, {
    ...scope,
    eventKey: "public-drop",
    createdAtMs: 20,
    canAccessAllPublicTeams: false,
    addedTeamIds: [],
    removedTeamIds: [],
  });
  await f.gate.assert(f.item, new AbortController().signal);
  f.access.state.teams.delete("child-team");
  f.gate.invalidate({ sessionId: "session" });
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("team access");
});

test.each(["generation", "revocation"])(
  "%s changing during a session read prevents code preparation",
  async (change) => {
    const f = await fixture();
    const original = f.access.adapter.session;
    f.access.adapter.session = async (...args) => {
      const result = await original(...args);
      if (change === "generation") await advanceLinearSessionGeneration(f.db, "session");
      else
        await revokeLinearInstallation(f.db, {
          ...scope,
          eventKey: "revoke",
          createdAtMs: 20,
        });
      return result;
    };
    await expect(f.gate.prepare(f.item, new AbortController().signal)).rejects.toThrow();
    expect(f.lifecycle.started).toEqual([]);
  },
);

test("verified ingress hydrates missing configured app user and rejects a mismatched canonical issue", async () => {
  const f = await fixture();
  const event = parseAgentEvent(
    JSON.stringify({
      ...scope,
      type: "AgentSessionEvent",
      action: "created",
      agentSession: { id: "session", issue: { id: "parent", team: { id: "parent-team" } } },
    }),
    "delivery",
    2,
  )!;
  expect(await f.gate.accept(event)).toBe(true);
  await expect(f.gate.accept({ ...event, issueId: "other" })).resolves.toBe(false);
  const calls = f.access.calls.length;
  const foreign = { ...event, payload: event.payload.replace('"client"', '"foreign"') };
  const denied = f.gate.accept(foreign, undefined, "acknowledge");
  await expect(denied).rejects.toThrow("another installation");
  expect(f.access.calls).toHaveLength(calls);
  expect(f.lifecycle.started).toEqual([]);
});

test("notification reconciliation performs no workflow mutation and stops a removed delegation", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  f.lifecycle.issue.assigneeId = "another-human";
  await f.gate.reconcile("parent");
  expect(f.stopped).toEqual([]);
  f.lifecycle.issue.delegateId = null;
  await f.gate.reconcile("parent");
  expect(f.stopped).toEqual(["session"]);
  expect(f.lifecycle.started).toHaveLength(2);
});

test("transient notification reads remain retryable and unrelated issues do not trigger access reads", async () => {
  const f = await fixture();
  await f.gate.reconcile("unrelated");
  expect(f.access.calls).toEqual([]);
  f.access.adapter.session = async () => {
    throw new Error("Temporary offline read");
  };
  await expect(f.gate.reconcile("parent")).rejects.toThrow("Temporary offline");
  expect(f.stopped).toEqual([]);
});

test("a Linear rate limit while checking task access waits for the reset instead of failing", async () => {
  const f = await fixture();
  const inspect = f.lifecycle.inspect.bind(f.lifecycle);
  let reads = 0;
  f.lifecycle.inspect = async (...args) => {
    if (++reads === 1) throw new LinearRateLimitError(0, {} as never);
    return inspect(...args);
  };
  await f.gate.assert(f.item, new AbortController().signal);
  expect(reads).toBeGreaterThan(1);
  expect(f.stopped).toEqual([]);
});

function linearReads(f: Awaited<ReturnType<typeof fixture>>) {
  return f.access.calls.length + f.lifecycle.inspected.length;
}

test("a task that runs 50 git operations reads Linear task access once", async () => {
  const f = await fixture(true);
  const signal = new AbortController().signal;
  await f.gate.assert(f.item, signal);
  const once = linearReads(f);
  await f.gate.prepare(f.item, signal);
  for (let i = 0; i < 50; i++) {
    f.clock.now += 60_000;
    await f.gate.assert(f.item, signal);
    await f.gate.assertDelivery("session", signal, {
      itemId: f.item.id,
      isCurrent: async () => true,
    });
  }
  expect(linearReads(f)).toBe(once);
  expect(f.lifecycle.started.map((input) => input.issueId)).toEqual(["child", "parent"]);
  expect(f.stopped).toEqual([]);
});

test("a webhook that lands while access is being read keeps the answer from being stored", async () => {
  const f = await fixture();
  const signal = new AbortController().signal;
  const inspect = f.lifecycle.inspect.bind(f.lifecycle);
  f.lifecycle.inspect = async (...args) => {
    const issue = await inspect(...args);
    if (f.lifecycle.inspected.length === 1) f.gate.invalidate({ issueId: "parent" });
    return issue;
  };
  await f.gate.assert(f.item, signal);
  const before = linearReads(f);
  await f.gate.assert(f.item, signal);
  expect(linearReads(f)).toBeGreaterThan(before);
});

test("an undelegation webhook stops the task before its next git operation", async () => {
  const f = await fixture(true);
  const signal = new AbortController().signal;
  await f.gate.prepare(f.item, signal);
  f.clock.now += 60 * 60_000;
  await f.gate.assert(f.item, signal);
  f.lifecycle.issue.delegateId = null;
  f.gate.invalidate({ issueId: "parent" });
  await expect(f.gate.assert(f.item, signal)).rejects.toThrow("removed");
  expect(f.stopped).toEqual(["session"]);
});

test("a session stop webhook stops the task before its next git operation without reading Linear", async () => {
  const f = await fixture(true);
  const signal = new AbortController().signal;
  await f.gate.prepare(f.item, signal);
  await f.gate.assert(f.item, signal);
  const before = linearReads(f);
  await advanceLinearSessionGeneration(f.db, "session", { stop: true, now: f.clock.now });
  f.gate.invalidate({ sessionId: "session" });
  await expect(f.gate.assert(f.item, signal)).rejects.toThrow("stopped or superseded");
  expect(linearReads(f)).toBe(before);
});

test("an undelegation invalidates the cached access and the re-read stops the task", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  await f.gate.assert(f.item, new AbortController().signal);
  f.lifecycle.issue.delegateId = null;
  await f.gate.assert(f.item, new AbortController().signal);
  expect(f.stopped).toEqual([]);
  f.gate.invalidate({ issueId: "parent" });
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("removed");
  expect(f.stopped).toEqual(["session"]);
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("removed");
});

test("a publication-critical check always reads Linear", async () => {
  const f = await fixture(true);
  await f.gate.prepare(f.item, new AbortController().signal);
  await f.gate.assert(f.item, new AbortController().signal);
  const before = linearReads(f);
  await f.gate.assert(f.item, new AbortController().signal, { fresh: true });
  expect(linearReads(f) - before).toBe(5);
  f.lifecycle.issue.delegateId = null;
  await expect(
    f.gate.assert(f.item, new AbortController().signal, { fresh: true }),
  ).rejects.toThrow("removed");
});

test("a failed access check is never cached", async () => {
  const f = await fixture();
  f.access.adapter.session = async () => {
    throw new Error("Temporary offline read");
  };
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("offline");
  await expect(f.gate.assert(f.item, new AbortController().signal)).rejects.toThrow("offline");
});

test("a task queued behind a blocker is cancelled when its issue is undelegated and does not start after", async () => {
  const f = await fixture(true);
  const cancelled: string[] = [];
  await stopUndelegatedIssue(
    f.db,
    { ...scope, issueId: "parent", createdAtMs: Date.now() },
    { notify: (command) => cancelled.push(command.itemId) },
  );
  expect(cancelled).toEqual([f.item.id]);
  const item = (await getWorkItem(f.db, f.item.id))!;
  expect(item.state).toBe("cancelled");
  await expect(f.gate.prepare(item, new AbortController().signal)).rejects.toThrow(
    "Linear task was stopped or superseded.",
  );
  expect(f.lifecycle.started).toEqual([]);
  expect(f.access.calls).toEqual([]);
});

test("an undelegation that predates the task leaves it queued", async () => {
  const f = await fixture(true);
  await stopUndelegatedIssue(
    f.db,
    { ...scope, issueId: "parent", createdAtMs: 0 },
    { notify: () => {} },
  );
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
});

test("a webhook stop and the polled copy of the same activity get the same answer from the stored installation", async () => {
  const f = await fixture();
  const webhook = parseAgentEvent(
    JSON.stringify({
      ...scope,
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: { id: "session", issue: { id: "parent" } },
      agentActivity: { id: "activity", signal: "stop", content: { type: "prompt", body: "" } },
    }),
    "delivery",
    2,
  )!;
  expect(webhook.signal).toBe("stop");
  const polled = {
    ...webhook,
    dedupeKey: "activity:activity:stop",
    deliveryId: null,
    source: "poll" as const,
    payload: JSON.stringify({ kind: "stop", reason: "agent" }),
  };
  expect([await f.gate.accept(webhook), await f.gate.accept(polled)]).toEqual([true, true]);
  await revokeLinearInstallation(f.db, { ...scope, eventKey: "revoke", createdAtMs: 20 });
  expect([await f.gate.accept(webhook), await f.gate.accept(polled)]).toEqual([false, false]);
});
