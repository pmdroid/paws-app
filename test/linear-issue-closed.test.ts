import { afterEach, describe, expect, test } from "bun:test";
import { CommandBus, JOB_KIND } from "../src/core";
import {
  applyWorkItemEvent,
  beginMergeCall,
  endMergeCall,
  drainCommands,
  bindLinearSessionTask,
  getWorkItem,
  listJobs,
  listOutbox,
  recordConfirmedRemoteMerge,
  recordLinearInstallation,
  setJournalSink,
} from "../src/db";
import { intakeDelegatedIssue } from "../src/intake";
import {
  createFakeTracker,
  createInboxStore,
  linearIssueClosedEvent,
  parseAgentEvent,
  parseLinearIssueClosed,
  parsePolledUndelegation,
  startCatchUpPoller,
  type AcceptedLinearEvent,
  type IntakeSighting,
} from "../src/linear";
import { closeClosedIssueTasks, issueClosedResponse, stopUndelegatedIssue } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

async function fixture() {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: [],
    },
  ]);
  const task = await intakeDelegatedIssue(db, tracker, { linearIssueId: "issue" });
  if (!task.ok) throw new Error("Unexpected issue cycle");
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  await bindLinearSessionTask(db, "session", task.delegation.id, { actorId: "human" });
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  cleanup.push(restore);
  return { home, db, task, item: task.items[0]!, journal };
}

function issueUpdate(stateType: string, updatedFrom: Record<string, unknown> = { stateId: "old" }) {
  const at = new Date(Date.now() + 1_000).toISOString();
  return {
    ...scope,
    type: "Issue",
    action: "update",
    createdAt: at,
    data: {
      id: "issue",
      identifier: "ENG-1",
      stateId: "closed",
      state: { id: "closed", type: stateType, name: stateType },
      ...(stateType === "completed" ? { completedAt: at } : {}),
      ...(stateType === "canceled" || stateType === "duplicate" ? { canceledAt: at } : {}),
    },
    updatedFrom,
  };
}

test("an issue moved to Canceled cancels a queued task", async () => {
  const f = await fixture();
  const notified: string[] = [];
  const event = parseAgentEvent(
    JSON.stringify(issueUpdate("canceled")),
    "issue-canceled",
    Date.now(),
  )!;
  const closed = parseLinearIssueClosed(event);
  expect(closed).toMatchObject({ issueId: "issue", organizationId: "org", stateType: "canceled" });
  const outcomes = await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed!), {
    notify: (command) => notified.push(command.itemId),
  });
  expect(outcomes).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(notified).toEqual([f.item.id]);
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("cancelled", "Linear"),
  ]);
  expect(f.journal.some((line) => line.includes("ENG-1 cancelled"))).toBe(true);
});

test("a failed task whose issue moves to Duplicate is cancelled with the canceled response", async () => {
  const f = await fixture();
  await applyWorkItemEvent(f.db, f.item.id, "start_timed_out");
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("failed");
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("duplicate")), "issue-duplicate", Date.now())!,
  )!;
  expect(closed.stateType).toBe("canceled");
  expect(
    await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} }),
  ).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("cancelled", "Linear"),
  ]);
});

test("a confirmed merge from the task's own branch completes the task as merged", async () => {
  const f = await fixture();
  for (const step of ["dispatched", "turn_ended", "closeout_accepted"] as const)
    await applyWorkItemEvent(f.db, f.item.id, step);
  await recordConfirmedRemoteMerge(f.db, {
    itemId: f.item.id,
    repositoryOwner: "acme",
    repositoryName: "app",
    pullNumber: 7,
    pullUrl: null,
    mergeSha: "abc",
    confirmedAt: Date.now(),
  });
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("completed")), "issue-merged", Date.now())!,
  )!;
  const outcomes = await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), {
    notify: () => {},
  });
  expect(outcomes).toEqual([{ itemId: f.item.id, outcome: "merged" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("merged");
});

test("Done cancels a merge-queue task without a confirmed merge and completes its session", async () => {
  const f = await fixture();
  for (const step of ["dispatched", "turn_ended", "closeout_accepted"] as const)
    await applyWorkItemEvent(f.db, f.item.id, step);
  const closed = parseLinearIssueClosed(
    parseAgentEvent(JSON.stringify(issueUpdate("completed")), "issue-queued", Date.now())!,
  )!;
  expect(
    await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} }),
  ).toEqual([{ itemId: f.item.id, outcome: "cancelled" }]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  const responses = (await listOutbox(f.db)).filter(
    (row) => (row.payload as { kind?: string }).kind === "response",
  );
  expect(responses.map((row) => (row.payload as { body: string }).body)).toEqual([
    issueClosedResponse("completed", "Linear"),
  ]);
  expect(
    (await listJobs(f.db)).some(
      (job) =>
        job.queue === JOB_KIND.closeStoppedPull &&
        (job.payload as { itemId?: string }).itemId === f.item.id,
    ),
  ).toBe(true);
});

test("a task created after the issue closed is a later delegation and stays", async () => {
  const f = await fixture();
  const outcomes = await closeClosedIssueTasks(
    f.db,
    linearIssueClosedEvent({
      issueId: "issue",
      organizationId: "org",
      identifier: "ENG-1",
      stateType: "completed",
      closedAtMs: 0,
    }),
    { notify: () => {} },
  );
  expect(outcomes).toEqual([]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
});

test("the catch-up poll closes the tasks of an issue whose webhook was missed", async () => {
  const f = await fixture();
  await applyWorkItemEvent(f.db, f.item.id, "start_timed_out");
  const store = createInboxStore(f.db);
  const closedAtMs = Date.now() + 1_000;
  const sighting: IntakeSighting = {
    sessions: [],
    issues: [
      {
        id: "issue",
        identifier: "ENG-1",
        updatedAtMs: closedAtMs,
        labeled: false,
        delegated: false,
        closed: { stateType: "completed", closedAtMs },
      },
      {
        id: "unrelated",
        identifier: "ENG-9",
        updatedAtMs: closedAtMs,
        labeled: false,
        delegated: false,
        closed: { stateType: "completed", closedAtMs },
      },
    ],
    comments: [],
    activities: [],
    budget: null,
    caughtUp: true,
    queried: true,
  };
  const seen: AcceptedLinearEvent[] = [];
  const poller = startCatchUpPoller({
    source: { poll: async () => sighting },
    store,
    db: f.db,
    onEvent: async (event) => {
      seen.push(event);
      const closed = parseLinearIssueClosed(event);
      if (closed)
        await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), { notify: () => {} });
      return false;
    },
    sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
  });
  cleanup.push(() => void poller.stop());
  await poller.pollNow();
  expect(seen.map((event) => event.issueId)).toEqual(["issue"]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(await store.get(seen[0]!.dedupeKey)).not.toBeNull();
  expect((await store.listUnhandled()).map((event) => event.dedupeKey)).not.toContain(
    seen[0]!.dedupeKey,
  );
});

test("the catch-up poll stops the queued task of an issue no longer delegated to Paws", async () => {
  const f = await fixture();
  const store = createInboxStore(f.db);
  const updatedAtMs = Date.now() + 1_000;
  const issue = { identifier: "ENG-1", updatedAtMs, delegated: false, closed: null };
  const sighting: IntakeSighting = {
    sessions: [],
    issues: [
      { ...issue, id: "issue", labeled: false, undelegated: true },
      { ...issue, id: "unrelated", labeled: false, undelegated: true },
    ],
    comments: [],
    activities: [],
    budget: null,
    caughtUp: true,
    queried: true,
  };
  const seen: AcceptedLinearEvent[] = [];
  const stopped: string[] = [];
  const poller = startCatchUpPoller({
    source: { poll: async () => sighting },
    store,
    db: f.db,
    onEvent: async (event) => {
      seen.push(event);
      const undelegation = parsePolledUndelegation(event, scope.appUserId, scope.organizationId);
      if (undelegation)
        await stopUndelegatedIssue(f.db, undelegation, {
          notify: (command) => stopped.push(command.itemId),
        });
      return false;
    },
    sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
  });
  cleanup.push(() => void poller.stop());
  await poller.pollNow();
  expect(seen.map((event) => event.issueId)).toEqual(["issue"]);
  expect(stopped).toEqual([f.item.id]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  expect(await store.listUnhandled()).toEqual([]);
});

test("the catch-up poll leaves a task alone while its issue is delegated or labeled", async () => {
  const f = await fixture();
  const updatedAtMs = Date.now() + 1_000;
  const issue = { id: "issue", identifier: "ENG-1", updatedAtMs, closed: null };
  const seen: AcceptedLinearEvent[] = [];
  for (const state of [
    { delegated: true, undelegated: false, labeled: false },
    { delegated: false, undelegated: true, labeled: true },
  ]) {
    const poller = startCatchUpPoller({
      source: {
        poll: async () => ({
          sessions: [],
          issues: [{ ...issue, ...state }],
          comments: [],
          activities: [],
          budget: null,
          caughtUp: true,
          queried: true,
        }),
      },
      store: createInboxStore(f.db),
      db: f.db,
      onEvent: async (event) => {
        if (parsePolledUndelegation(event, scope.appUserId, scope.organizationId)) seen.push(event);
        return false;
      },
      sleeper: { wait: () => new Promise(() => {}), wake: () => {} },
    });
    cleanup.push(() => void poller.stop());
    await poller.pollNow();
  }
  expect(seen).toEqual([]);
  expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
});

describe("parseLinearIssueClosed", () => {
  const parse = (payload: object) =>
    parseLinearIssueClosed(parseAgentEvent(JSON.stringify(payload), "delivery", Date.now())!);

  test("only a state change into a completed or canceled state counts", () => {
    expect(parse(issueUpdate("completed"))?.stateType).toBe("completed");
    expect(parse(issueUpdate("canceled"))?.stateType).toBe("canceled");
    expect(parse(issueUpdate("started"))).toBeNull();
    expect(parse(issueUpdate("completed", { title: "Old" }))).toBeNull();
    expect(parse({ ...issueUpdate("completed"), action: "create" })).toBeNull();
    expect(parse({ ...issueUpdate("completed"), type: "Comment" })).toBeNull();
  });
});

for (const exit of ["closed", "undelegated"] as const) {
  test(`an issue ${exit} during a merge records a deferred cancel without interrupting the call`, async () => {
    const f = await fixture();
    await applyWorkItemEvent(f.db, f.item.id, "dispatched");
    await applyWorkItemEvent(f.db, f.item.id, "turn_ended");
    await applyWorkItemEvent(f.db, f.item.id, "closeout_accepted");
    const now = Date.now() + 1_000;
    await beginMergeCall(f.db, f.item.id, "head", now);
    let notified = 0;
    const interrupted: string[] = [];
    const options = {
      notify: () => {
        notified++;
      },
      interrupt: async (id: string) => {
        interrupted.push(id);
      },
    };
    if (exit === "closed") {
      const closed = parseLinearIssueClosed(
        parseAgentEvent(JSON.stringify(issueUpdate("canceled")), "closed", now)!,
      )!;
      expect(
        await closeClosedIssueTasks(f.db, linearIssueClosedEvent(closed), {
          ...options,
          now: () => now,
        }),
      ).toEqual([]);
    } else {
      await stopUndelegatedIssue(
        f.db,
        {
          organizationId: scope.organizationId,
          appUserId: scope.appUserId,
          issueId: "issue",
          createdAtMs: now,
        },
        options,
      );
    }
    expect(notified).toBe(0);
    expect(interrupted).toEqual([]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "merge_queue",
      cancelRequested: false,
    });
    expect(
      (await listJobs(f.db)).filter(
        (job) => job.queue === JOB_KIND.command && job.status === "pending",
      ),
    ).toHaveLength(1);
    await endMergeCall(f.db, f.item.id);
    await drainCommands(f.db, new CommandBus(), now + 2_000);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("cancelled");
  });
}
