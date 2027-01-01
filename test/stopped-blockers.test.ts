import { expect, onTestFinished, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND, type WorkItemState } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  saveItemDependenciesSteps,
  releaseClosedIssueBlockerSteps,
  itemQuestionRowsSteps,
  type DependencyNode,
} from "../src/db";
import { blockingIssuesSteps } from "../src/intake";
import { Orchestrator } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { refreshWorkBlockers } from "../src/work-start";
import { workspaceAdmission } from "./fake-workspace";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

async function fixture() {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1000);
  const paws = new Orchestrator({
    store: db,
    clock,
    readRepositoryConfig: fixtureRepositoryConfig,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
    publicUrl: "https://paws.example",
  });
  onTestFinished(async () => {
    await paws.shutdown();
    await close();
  });
  const add = async (id: string, state: WorkItemState = "queued", source?: string) => {
    await insertQueuedItem(db, { id, sessionKey: id, now: clock.now() });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          state,
          ...(source
            ? {
                issueProvider: "fake",
                issueKey: id,
                issueExternalId: source,
                issueInstance: "fake",
              }
            : {}),
        })
        .where(eq(q.t.workItem.id, id)),
    );
    clock.advance(1);
  };
  const save = (item: string, edges: DependencyNode[]) =>
    db.transaction((q) => saveItemDependenciesSteps(q, item, edges));
  const tick = async () => {
    clock.advance(1000);
    await paws.reconcileExecution();
  };
  const open = (id = "work") => findOpenQuestion(db, id);
  const answer = async (body: string, id = "work") => {
    const question = await open(id);
    if (!question) throw new Error("Missing blocker question");
    expect(
      await paws.answerFromPaws({
        questionId: question.id,
        answer: body,
        answeredBy: "owner",
      }),
    ).toBe("answered");
  };
  const blockers = (id = "work") => db.run((q) => blockingIssuesSteps(q, id));
  const state = async (id = "work") => (await getWorkItem(db, id))?.state;
  const starts = async () =>
    (await listJobs(db)).filter(
      (j) =>
        j.status === "pending" &&
        [JOB_KIND.start, JOB_KIND.resume].some((k) => j.queue === k) &&
        (j.payload as { itemId?: string }).itemId === "work",
    );
  await add("work");
  return { db, add, save, tick, open, answer, blockers, state, starts };
}

const edge = (ref: string) => ({ kind: "item", ref });
for (const stopped of ["failed", "cancelled", "completed"] as const) {
  test("a " + stopped + " blocker asks each dependent once until a person answers", async () => {
    const { db, add, save, tick, open, answer, blockers, state, starts } = await fixture();
    await add("other");
    await add("first", stopped);
    for (const id of ["work", "other"]) await save(id, [edge("first")]);
    await tick();
    await tick();
    for (const id of ["work", "other"]) {
      expect(await state(id)).toBe("awaiting_input");
      expect(await db.run((q) => itemQuestionRowsSteps(q, id))).toHaveLength(1);
      const question = await open(id);
      expect(question?.body).toContain("[first](https://paws.example/dashboard/issues/first)");
      expect(question?.body).toContain(stopped);
      expect(question?.options).toEqual(["Start anyway", "Cancel this work"]);
      expect(await blockers(id)).toEqual(["first"]);
    }
    expect(await starts()).toEqual([]);
    await answer("Cancel this work", "other");
    expect(await state("other")).toBe("cancelled");
    await answer("Start anyway");
    expect(await state()).toBe("queued");
    expect(await blockers()).toEqual([]);
    await tick();
    expect(await starts()).toHaveLength(1);
  });
}

test("permission stays on the named edge across a source refresh and ends when removed", async () => {
  const { db, add, save, tick, answer, blockers, open } = await fixture();
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({
        issueProvider: "fake",
        issueInstance: "fake",
        issueExternalId: "work-1",
        issueKey: "work",
      })
      .where(eq(q.t.workItem.id, "work")),
  );
  await add("failed", "failed", "source-1");
  await add("running", "running");
  const tracker = { kind: "fake", ref: "source-1" };
  const edges = [tracker, edge("running")];
  await save("work", edges);
  await tick();
  await add("later", "cancelled");
  edges.push(edge("later"));
  await save("work", edges);
  await answer("Start anyway");
  await tick();
  expect((await open())?.body).toContain("[later]");
  expect((await open())?.body).not.toContain("[failed]");
  const refresh = async (blocked: boolean) =>
    refreshWorkBlockers(db, {
      instance: "fake",
      issue: { provider: "fake", externalId: "work-1" },
      blockedBy: blocked ? [{ externalId: "source-1", hold: null }] : [],
      blockersReadAt: 6000,
    });
  await refresh(true);
  expect(await blockers()).toEqual(["later", "running"]);
  await refresh(false);
  await refresh(true);
  expect(await blockers()).toContain("failed");
});

test("retrying the blocker closes its question and keeps the dependency until the merge", async () => {
  const { db, add, save, tick, open, blockers, state } = await fixture();
  await add("first", "failed");
  await save("work", [edge("first")]);
  await tick();
  expect(await open()).not.toBeNull();
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, "first")),
  );
  await tick();
  expect(await open()).toBeNull();
  expect(await state()).toBe("queued");
  expect(await blockers()).toEqual(["first"]);
  await seed(
    db,
    (q) => q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, "first")),
    (q) =>
      q.orm.insert(q.t.remoteMergeFact).values({
        itemId: "first",
        repositoryOwner: "acme",
        repositoryName: "app",
        pullNumber: 1,
        mergeSha: "abcd",
        confirmedAt: 5000,
      }),
  );
  await tick();
  expect(await blockers()).toEqual([]);
});

test("a blocker that stops after an unchanged wait asks, and removing the relation closes it", async () => {
  const { db, add, save, tick, open, state } = await fixture();
  await add("first", "awaiting_input");
  await save("work", [edge("first")]);
  await tick();
  expect(await open()).toBeNull();
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "first")),
  );
  await tick();
  expect(await open()).not.toBeNull();
  await save("work", []);
  await tick();
  expect(await open()).toBeNull();
  expect(await state()).toBe("queued");
});

test("a newer item for the same source cannot be released by the previous decision", async () => {
  const { add, save, tick, answer, blockers, open } = await fixture();
  await add("old", "cancelled", "first");
  await save("work", [{ kind: "fake", ref: "first" }]);
  await tick();
  expect((await open())?.body).toContain("[old]");
  await add("new", "failed", "first");
  await answer("Start anyway");
  await tick();
  expect(await blockers()).toEqual(["new"]);
  expect((await open())?.body).toContain("[new]");
});

test("a free text reply cannot release blockers and a new attempt makes the question obsolete", async () => {
  const { add, save, tick, answer, blockers, open, state } = await fixture();
  await add("old", "cancelled", "first");
  await save("work", [{ kind: "fake", ref: "first" }]);
  await tick();
  await answer("Explain");
  expect(await blockers()).toEqual(["old"]);
  expect(await open()).not.toBeNull();
  await add("retry", "running", "first");
  await tick();
  expect(await open()).toBeNull();
  expect(await state()).toBe("queued");
  expect(await blockers()).toEqual(["retry"]);
});

test("a cancelled replacement is named instead of an older completed attempt and closing the tracker issue releases the work", async () => {
  const { db, add, save, tick, open, blockers, state, starts } = await fixture();
  await add("first", "completed", "shared");
  await add("replacement", "cancelled", "shared");
  const node = { kind: "fake", ref: "shared" };
  await save("work", [node]);
  await tick();
  expect((await open())?.body).toContain("[replacement]");
  await db.transaction((q) => releaseClosedIssueBlockerSteps(q, node, null));
  await tick();
  expect(await open()).toBeNull();
  expect(await state()).toBe("queued");
  expect(await blockers()).toEqual([]);
  expect(await starts()).toHaveLength(1);
});

test("a completed local edit awaits acceptance without offering to bypass it", async () => {
  const { db, add, save, tick, open, blockers, state, starts } = await fixture();
  await add("first", "completed");
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ delivery: "local_branch" })
      .where(eq(q.t.workItem.id, "first")),
  );
  await save("work", [edge("first")]);
  await tick();
  await tick();
  expect(await state()).toBe("queued");
  expect(await open()).toBeNull();
  expect(await blockers()).toEqual(["first"]);
  expect(await starts()).toEqual([]);
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ deliveredHead: "a".repeat(40) })
      .where(eq(q.t.workItem.id, "first")),
  );
  await tick();
  expect(await blockers()).toEqual([]);
  expect(await starts()).toHaveLength(1);
});
