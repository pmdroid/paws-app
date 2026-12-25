import { expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { ensureLinearSession, listOutbox, recordLinearInstallation } from "../src/db";
import { stopUndelegatedIssue } from "../src/loop";
import { seed } from "./pglite-fixtures";
import { createInboxStore, createLinearIntake, type AcceptedLinearEvent } from "../src/linear";
import type { EpicSnapshot } from "../src/core";
import { createParentFixturePg } from "./local/parent-fixture";

type Fixture = Awaited<ReturnType<typeof createParentFixturePg>>;

const parent: EpicSnapshot = {
  linearIssueId: "parent",
  identifier: "PAR-1",
  title: "Parent feature",
  description: "Parent body",
  teamId: "team",
  subIssues: [
    { linearIssueId: "child-a", identifier: "PAR-2", title: "First child", teamId: "team" },
    { linearIssueId: "child-b", identifier: "PAR-3", title: "Second child", teamId: "team" },
  ],
};

function created(sessionId: string, source: "webhook" | "poll"): AcceptedLinearEvent {
  return {
    dedupeKey: `session:${sessionId}:created`,
    deliveryId: source === "webhook" ? sessionId : null,
    source,
    action: "created",
    sessionId,
    issueId: "parent",
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: JSON.stringify({
      organizationId: "org",
      appUserId: "app",
      agentSession: {
        creatorId: "lead",
        issue: { id: "parent", identifier: "PAR-1", title: "Parent feature" },
        createdAt: new Date().toISOString(),
      },
    }),
  };
}

function linearIntake(f: Fixture) {
  const store = createInboxStore(f.db);
  const { queue, onEvent } = createLinearIntake({
    store,
    tracker: f.tracker,
    now: () => f.clock.now(),
    signal: new AbortController().signal,
    log: () => {},
    beforeAcknowledgement: async () => true,
    progressReporter: (event) => f.orchestrator.sessionProgressReporter(event, true),
    followUp: (event, _tracker, enriched) =>
      f.orchestrator.onLinearEvent(event, { enriched, awaitAdmission: false }),
    cancelWebhookIntake: (id) => f.orchestrator.cancelWebhookIntake(id),
  });
  return {
    store,
    async deliver(event: AcceptedLinearEvent) {
      await recordLinearInstallation(f.db, {
        sessionId: event.sessionId!,
        organizationId: "org",
        teamId: "team",
        oauthClientId: "client",
        appUserId: "app",
        observedAtMs: f.clock.now(),
      });
      await store.commit(event);
      if (event.source === "webhook") queue.arrive(event);
      else queue.wake();
      await queue.idle();
    },
    async close() {
      await queue.stop();
      await onEvent.close();
    },
  };
}

function publish(f: Fixture) {
  f.tracker.epics.set(parent.linearIssueId, parent);
  for (const issue of parent.subIssues)
    f.tracker.epics.set(issue.linearIssueId, { ...issue, description: null, subIssues: [] });
}

async function delegateParent(f: Fixture, sessionId: string) {
  publish(f);
  await ensureLinearSession(f.db, {
    sessionId,
    issueId: "parent",
    organizationId: "org",
    creatorId: "lead",
    now: f.clock.now(),
  });
  const admitted = await f.orchestrator.intakeLinearTask("parent", sessionId, `${sessionId}-task`);
  expect(admitted.ok).toBe(true);
}

function items(f: Fixture) {
  return f.db.run((q) =>
    q.all(
      q.orm
        .select({
          sessionKey: q.t.workItem.sessionKey,
          taskKey: q.t.workItem.taskKey,
          state: q.t.workItem.state,
        })
        .from(q.t.workItem)
        .orderBy(asc(q.t.workItem.createdAt)),
    ),
  );
}

async function responses(f: Fixture, sessionId: string) {
  return (await listOutbox(f.db, sessionId))
    .map((row) => row.payload as { kind?: string; body?: string })
    .filter((payload) => payload.kind === "response")
    .map((payload) => payload.body);
}

for (const source of ["webhook", "poll"] as const)
  test(`a second delegation of a delegated parent by ${source} is answered and settles`, async () => {
    const f = await createParentFixturePg({ authorizeEvents: true });
    const intake = linearIntake(f);
    try {
      await delegateParent(f, "parent-session");
      await intake.deliver(created("second", source));
      expect(await responses(f, "second")).toEqual([
        "PAR-1 is already delegated. Its sub-issues run in their own sessions. Stop the earlier session to start over.",
      ]);
      expect(
        (await items(f)).filter((item) => item.sessionKey === "second").map((item) => item.state),
      ).toEqual(source === "webhook" ? ["cancelled"] : []);
      expect(await intake.store.listUnhandled()).toEqual([]);
      expect(await f.db.run((q) => q.all(q.orm.select().from(q.t.parentDelegation)))).toHaveLength(
        1,
      );
    } finally {
      await intake.close();
      await f.close();
    }
  });

function parentDelegations(f: Fixture) {
  return f.db.run((q) =>
    q.all(
      q.orm
        .select({
          sessionId: q.t.parentDelegation.sessionId,
          stoppedAt: q.t.parentDelegation.stoppedAt,
        })
        .from(q.t.parentDelegation)
        .orderBy(asc(q.t.parentDelegation.createdAt)),
    ),
  );
}

async function heldSubIssues(f: Fixture) {
  return (await f.db.run((q) => q.all(q.orm.select().from(q.t.parentDelegationIssue)))).filter(
    (row) => row.releasedAt === null,
  );
}

function stop(sessionId: string, issueId: string, now: number): AcceptedLinearEvent {
  return {
    dedupeKey: `activity:${sessionId}-stop`,
    deliveryId: null,
    source: "webhook",
    action: "prompted",
    sessionId,
    issueId,
    activityId: `${sessionId}-stop`,
    body: null,
    signal: "stop",
    updatedAtMs: now,
    payload: "{}",
  };
}

test("Stop on a parent session delegated by webhook ends its parent delegation", async () => {
  const f = await createParentFixturePg({ authorizeEvents: true });
  const intake = linearIntake(f);
  try {
    publish(f);
    await intake.deliver(created("parent-session", "webhook"));
    expect(await items(f)).toEqual([
      {
        sessionKey: "parent-session",
        taskKey: "webhook-intake:parent-session",
        state: "cancelled",
      },
    ]);
    expect(await parentDelegations(f)).toEqual([{ sessionId: "parent-session", stoppedAt: null }]);

    await f.orchestrator.onLinearEvent(stop("parent-session", "parent", f.clock.now()));
    expect((await parentDelegations(f))[0]?.stoppedAt).not.toBeNull();
    expect(await heldSubIssues(f)).toEqual([]);
    expect(await responses(f, "parent-session")).toEqual(["Stopped from Linear."]);
  } finally {
    await intake.close();
    await f.close();
  }
});

test("unassigning Paws from an adopted parent ends its parent delegation so it can be delegated again", async () => {
  const f = await createParentFixturePg();
  try {
    await delegateParent(f, "parent-session");
    await stopUndelegatedIssue(
      f.db,
      { organizationId: "org", appUserId: "app", issueId: "parent", createdAtMs: f.clock.now() },
      { notify: () => {} },
    );
    expect((await parentDelegations(f))[0]?.stoppedAt).not.toBeNull();
    expect(await heldSubIssues(f)).toEqual([]);

    await delegateParent(f, "again");
    expect((await parentDelegations(f)).map((row) => row.stoppedAt === null)).toEqual([
      false,
      true,
    ]);
    expect((await heldSubIssues(f)).map((row) => row.parentDelegationId)).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("Stop on an ordinary session whose item merged posts nothing new", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.epics.set("solo", {
      linearIssueId: "solo",
      identifier: "SOL-1",
      title: "Solo",
      description: null,
      teamId: "team",
      subIssues: [],
    });
    await ensureLinearSession(f.db, {
      sessionId: "solo-session",
      issueId: "solo",
      organizationId: "org",
      creatorId: "lead",
      now: f.clock.now(),
    });
    const admitted = await f.orchestrator.intakeLinearTask("solo", "solo-session", "solo-task");
    expect(admitted.ok && admitted.items).toHaveLength(1);
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "merged" })
        .where(eq(q.t.workItem.sessionKey, "solo-session")),
    );
    const before = await listOutbox(f.db, "solo-session");
    await f.orchestrator.onLinearEvent(stop("solo-session", "solo", f.clock.now()));
    expect(await listOutbox(f.db, "solo-session")).toEqual(before);
  } finally {
    await f.close();
  }
});
