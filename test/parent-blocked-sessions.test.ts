import { confirmFakeMergePg } from "./fake-workspace";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ensureLinearSession, listOutbox } from "../src/db";
import { LinearGraphQLError } from "../src/linear";
import type { EpicSnapshot } from "../src/core";
import { json, seed } from "./pglite-fixtures";
import { createParentFixturePg } from "./local/parent-fixture";

type Fixture = Awaited<ReturnType<typeof createParentFixturePg>>;

function child(linearIssueId: string, identifier: string) {
  return {
    linearIssueId,
    identifier,
    title: identifier,
    description: `Implement ${identifier}`,
    teamId: "team",
  };
}

async function delegate(f: Fixture, subIssues: EpicSnapshot["subIssues"]) {
  const parent: EpicSnapshot = {
    linearIssueId: "parent",
    identifier: "PAR-1",
    title: "Parent",
    description: "Parent body",
    teamId: "team",
    subIssues,
  };
  f.tracker.epics.set(parent.linearIssueId, parent);
  for (const issue of subIssues)
    f.tracker.epics.set(issue.linearIssueId, {
      ...issue,
      description: issue.description ?? null,
      subIssues: [],
    });
  await ensureLinearSession(f.db, {
    sessionId: "parent-session",
    issueId: "parent",
    organizationId: "org",
    creatorId: "lead",
    now: f.clock.now(),
  });
  const admitted = await f.orchestrator.intakeLinearTask("parent", "parent-session", "parent-task");
  expect(admitted.ok).toBe(true);
  await f.parents.register(f.jobs);
  return admitted.delegation.id;
}

async function pass(f: Fixture) {
  f.clock.advance(30_000);
  await f.jobs.tick();
}

async function merge(f: Fixture, issueId: string) {
  const [item] = await f.db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.linearIssueId, issueId)),
    ),
  );
  await confirmFakeMergePg(f.db, item!.id);
  await seed(f.db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ state: "merged" })
      .where(eq(q.t.workItem.linearIssueId, issueId)),
  );
}

function deliverIssue(f: Fixture, issueId: string, identifier: string, stateType: string) {
  const at = f.clock.now();
  return seed(f.db, (q) =>
    q.orm.insert(q.t.inboxEvent).values({
      dedupeKey: `issue:${issueId}:${at}`,
      source: "webhook",
      action: "other",
      updatedAtMs: at,
      payload: json(f.db, {
        type: "Issue",
        action: "update",
        organizationId: "org",
        data: { id: issueId, identifier, state: { type: stateType } },
      }) as string,
      receivedAt: at,
      handled: 1,
    }),
  );
}

function rows(f: Fixture) {
  return f.db.run((q) =>
    q.all(
      q.orm
        .select({
          issueId: q.t.parentDelegationIssue.issueId,
          sessionId: q.t.parentDelegationIssue.sessionId,
          releasedAt: q.t.parentDelegationIssue.releasedAt,
        })
        .from(q.t.parentDelegationIssue)
        .orderBy(q.t.parentDelegationIssue.position),
    ),
  );
}

async function released(f: Fixture) {
  return (await rows(f)).filter((row) => row.releasedAt !== null).map((row) => row.issueId);
}

async function parentSummaries(f: Fixture) {
  return (await listOutbox(f.db))
    .filter((row) => row.orderingKey === "parent-session")
    .map((row) => (row.payload as { body: string }).body);
}

async function stoppedAt(f: Fixture) {
  const [row] = await f.db.run((q) =>
    q.all(q.orm.select({ stoppedAt: q.t.parentDelegation.stoppedAt }).from(q.t.parentDelegation)),
  );
  return row?.stoppedAt ?? null;
}

const duplicateRefusal = () =>
  new LinearGraphQLError("cannot start coding session on duplicate issue", []);

async function waiting(f: Fixture, parent: string) {
  return Object.fromEntries(
    (await f.parents.progress(parent)).map((sub) => [sub.issueId, sub.waitingFor]),
  );
}

test("a chain of sub-issues opens each Linear session only after its blocker merges", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("b", [{ blockerLinearIssueId: "a", blockedLinearIssueId: "b" }]);
    f.tracker.deps.set("c", [{ blockerLinearIssueId: "b", blockedLinearIssueId: "c" }]);
    const parent = await delegate(f, [child("a", "CH-1"), child("b", "CH-2"), child("c", "CH-3")]);
    await f.jobs.tick();
    expect(f.started).toEqual(["a"]);
    expect(await waiting(f, parent)).toEqual({ a: [], b: ["CH-1"], c: ["CH-2"] });

    await pass(f);
    expect(f.started).toEqual(["a"]);

    await merge(f, "a");
    await pass(f);
    expect(f.started).toEqual(["a", "b"]);
    expect(await waiting(f, parent)).toEqual({ a: [], b: [], c: ["CH-2"] });

    await pass(f);
    expect(f.started).toEqual(["a", "b"]);

    await merge(f, "b");
    await pass(f);
    expect(f.started).toEqual(["a", "b", "c"]);
  } finally {
    await f.close();
  }
});

test("a sub-issue blocked by an issue Paws does not manage opens once Linear says it is Done", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("a", [{ blockerLinearIssueId: "outside", blockedLinearIssueId: "a" }]);
    await deliverIssue(f, "outside", "OUT-1", "started");
    const parent = await delegate(f, [child("a", "CH-1")]);
    await f.jobs.tick();
    expect(f.started).toEqual([]);
    expect(await waiting(f, parent)).toEqual({ a: ["OUT-1"] });

    f.clock.advance(1);
    await deliverIssue(f, "outside", "OUT-1", "completed");
    await pass(f);
    expect(f.started).toEqual(["a"]);
  } finally {
    await f.close();
  }
});

test("a sub-issue blocked by an issue Paws does not manage opens once Linear says it is Canceled", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("a", [{ blockerLinearIssueId: "outside", blockedLinearIssueId: "a" }]);
    await deliverIssue(f, "outside", "OUT-1", "started");
    const parent = await delegate(f, [child("a", "CH-1")]);
    await f.jobs.tick();
    expect(f.started).toEqual([]);

    f.clock.advance(1);
    await deliverIssue(f, "outside", "OUT-1", "canceled");
    await pass(f);
    expect(f.started).toEqual(["a"]);
    expect(await waiting(f, parent)).toEqual({ a: [] });
  } finally {
    await f.close();
  }
});

test("a sub-issue opens once its blocker sub-issue is canceled in Linear and its work is stopped", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("b", [{ blockerLinearIssueId: "a", blockedLinearIssueId: "b" }]);
    const parent = await delegate(f, [child("a", "CH-1"), child("b", "CH-2")]);
    await f.jobs.tick();
    expect(f.started).toEqual(["a"]);
    expect(await waiting(f, parent)).toEqual({ a: [], b: ["CH-1"] });

    await seed(f.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ cancelRequested: 1 })
        .where(eq(q.t.workItem.linearIssueId, "a")),
    );
    await deliverIssue(f, "a", "CH-1", "canceled");
    await pass(f);
    expect(f.started).toEqual(["a", "b"]);
    expect(await waiting(f, parent)).toEqual({ a: [], b: [] });
  } finally {
    await f.close();
  }
});

test("the recurring job opens no session for a sub-issue that is still blocked", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("a", [{ blockerLinearIssueId: "outside", blockedLinearIssueId: "a" }]);
    await deliverIssue(f, "outside", "OUT-1", "started");
    await delegate(f, [child("a", "CH-1")]);
    for (let i = 0; i < 3; i++) await pass(f);
    expect(f.started).toEqual([]);
    expect(
      (
        await f.db.run((q) =>
          q.all(
            q.orm.select({ lastError: q.t.parentDelegation.lastError }).from(q.t.parentDelegation),
          ),
        )
      )[0]?.lastError,
    ).toBeNull();
    expect(
      (await listOutbox(f.db))
        .filter((row) => row.orderingKey === "parent-session")
        .map((row) => (row.payload as { body: string }).body),
    ).toEqual([
      [
        "Started the work in 1 sub-issue. It runs in its own session, so reply there to steer it.",
        "* CH-1 CH-1: waits for outside",
        "",
        "Stop this session to stop it.",
      ].join("\n"),
    ]);
  } finally {
    await f.close();
  }
});

test("the parent summary never says started for a sub-issue whose session is held", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("a", [{ blockerLinearIssueId: "outside", blockedLinearIssueId: "a" }]);
    await deliverIssue(f, "outside", "OUT-1", "started");
    f.issues.set("outside", {
      id: "outside",
      identifier: "OUT-1",
      teamId: "team",
      assigneeId: null,
      delegateId: null,
      stateType: "canceled",
    });
    await delegate(f, [child("a", "CH-1")]);
    await f.jobs.tick();
    expect(f.started).toEqual([]);
    expect(
      (await listOutbox(f.db))
        .filter((row) => row.orderingKey === "parent-session")
        .map((row) => (row.payload as { body: string }).body),
    ).toEqual([
      [
        "Started the work in 1 sub-issue. It runs in its own session, so reply there to steer it.",
        "* CH-1 CH-1: waits for OUT-1",
        "",
        "Stop this session to stop it.",
      ].join("\n"),
    ]);
  } finally {
    await f.close();
  }
});

test("a delegated parent adopts only its open sub-issues and leaves a Duplicate one out", async () => {
  const f = await createParentFixturePg();
  try {
    await delegate(f, [{ ...child("a", "CH-1"), stateType: "duplicate" }, child("b", "CH-2")]);
    expect((await rows(f)).map((row) => row.issueId)).toEqual(["b"]);
    await f.jobs.tick();
    expect(f.attempts).toEqual(["b"]);
  } finally {
    await f.close();
  }
});

test("a sub-issue blocked by an issue marked Duplicate in Linear opens its session", async () => {
  const f = await createParentFixturePg();
  try {
    f.tracker.deps.set("a", [{ blockerLinearIssueId: "outside", blockedLinearIssueId: "a" }]);
    await deliverIssue(f, "outside", "OUT-1", "duplicate");
    const parent = await delegate(f, [child("a", "CH-1")]);
    await f.jobs.tick();
    expect(f.started).toEqual(["a"]);
    expect(await waiting(f, parent)).toEqual({ a: [] });
  } finally {
    await f.close();
  }
});

test("a sub-issue Linear refuses is released and the others still open their sessions", async () => {
  const f = await createParentFixturePg();
  try {
    f.refusals.set("a", duplicateRefusal());
    await delegate(f, [child("a", "CH-1"), child("b", "CH-2"), child("c", "CH-3")]);
    await f.jobs.tick();
    expect(f.started).toEqual(["b", "c"]);
    expect(await released(f)).toEqual(["a"]);
    expect(await parentSummaries(f)).toEqual([
      [
        "Started the work in 2 sub-issues. Each runs in its own session, so reply there to steer it.",
        "* CH-1 CH-1: not started, Linear refused (cannot start coding session on duplicate issue)",
        "* CH-2 CH-2: started",
        "* CH-3 CH-3: started",
        "",
        "Stop this session to stop them all.",
      ].join("\n"),
    ]);
    await pass(f);
    expect(f.attempts).toEqual(["a", "b", "c"]);
  } finally {
    await f.close();
  }
});

test("a sub-issue canceled in Linear after adoption is released without opening a session", async () => {
  const f = await createParentFixturePg();
  try {
    await delegate(f, [child("a", "CH-1"), child("b", "CH-2")]);
    await deliverIssue(f, "a", "CH-1", "canceled");
    await f.jobs.tick();
    expect(f.attempts).toEqual(["b"]);
    expect(await released(f)).toEqual(["a"]);
  } finally {
    await f.close();
  }
});

test("a transport failure opening a sub-issue session releases nothing and the next run retries", async () => {
  const f = await createParentFixturePg();
  try {
    f.refusals.set("a", new Error("fetch failed"));
    await delegate(f, [child("a", "CH-1")]);
    await f.jobs.tick();
    expect(f.started).toEqual([]);
    expect(await released(f)).toEqual([]);
    expect(await parentSummaries(f)).toEqual([]);

    f.refusals.delete("a");
    await pass(f);
    expect(f.started).toEqual(["a"]);
  } finally {
    await f.close();
  }
});

test("when Linear refuses every sub-issue the summary posts and the parent delegation stops", async () => {
  const f = await createParentFixturePg();
  try {
    f.refusals.set("a", duplicateRefusal());
    f.refusals.set("b", duplicateRefusal());
    await delegate(f, [child("a", "CH-1"), child("b", "CH-2")]);
    await f.jobs.tick();
    expect(f.started).toEqual([]);
    expect(await released(f)).toEqual(["a", "b"]);
    expect(await parentSummaries(f)).toEqual([
      [
        "Started no sub-issues.",
        "* CH-1 CH-1: not started, Linear refused (cannot start coding session on duplicate issue)",
        "* CH-2 CH-2: not started, Linear refused (cannot start coding session on duplicate issue)",
      ].join("\n"),
    ]);
    expect(await stoppedAt(f)).not.toBeNull();
  } finally {
    await f.close();
  }
});
