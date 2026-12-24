import { expect, test } from "bun:test";
import {
  advanceLinearSessionGeneration,
  ensureLinearSession,
  getTaskClassification,
  resolveTaskClassificationSteps,
  saveTaskClassification,
} from "../src/db";
import { createTaskPlanner } from "../src/loop";
import { tempHome, withHomeStore } from "./helpers";
import { tempStore } from "./pglite";

async function fixture(rejectAbort: boolean) {
  const { db, close } = await tempStore();
  await ensureLinearSession(db, { sessionId: "session" });
  const traces: string[] = [];
  const started = Promise.withResolvers<void>();
  const planner = createTaskPlanner({
    store: db,
    helper: async ({ prompt, signal }) => {
      traces.push(prompt);
      if (traces.length === 1) {
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        if (rejectAbort) signal.throwIfAborted();
      }
      return { mode: "answer" };
    },
  });
  const plan = (taskKey: string) =>
    planner.plan({ taskKey, sessionId: "session", request: async () => "Explain the code." });
  const waitForFirst = () => started.promise;
  return { db, close, planner, traces, plan, waitForFirst };
}

test.each([false, true])(
  "replacement planning joins one classifier and reuses its result when the model rejects on abort=%s",
  async (rejectAbort) => {
    const f = await fixture(rejectAbort);
    try {
      const first = f.plan("first").catch((error: unknown) => error);
      await f.waitForFirst();
      await advanceLinearSessionGeneration(f.db, "session");
      expect(await Promise.all([f.plan("replacement"), f.plan("replacement")])).toEqual([
        { mode: "answer" },
        { mode: "answer" },
      ]);
      expect(await first).toBeInstanceOf(Error);
      expect(f.traces).toHaveLength(2);
      expect(await getTaskClassification(f.db, "first")).toBeNull();
      expect(await f.plan("replacement")).toEqual({ mode: "answer" });
      expect(f.traces).toHaveLength(2);
    } finally {
      await f.planner.stop();
      await f.close();
    }
  },
  15000,
);

test.each([false, true])(
  "Stop joins classification and rejects waiting replacement when the model rejects on abort=%s",
  async (rejectAbort) => {
    const f = await fixture(rejectAbort);
    try {
      const first = f.plan("first").catch((error: unknown) => error);
      await f.waitForFirst();
      await advanceLinearSessionGeneration(f.db, "session");
      const next = f.plan("replacement").catch((error: unknown) => error);
      await f.planner.stop("session");
      expect(await first).toBeInstanceOf(Error);
      expect(await next).toBeInstanceOf(Error);
      expect(f.traces).toHaveLength(1);
      expect(await getTaskClassification(f.db, "first")).toBeNull();
      expect(await getTaskClassification(f.db, "replacement")).toBeNull();
    } finally {
      await f.planner.stop();
      await f.close();
    }
  },
  15000,
);

test("a clarification resolution preserves its child-task redirect and guidance across restart", async () => {
  const home = tempHome();
  await withHomeStore(home, async (db) => {
    await saveTaskClassification(db, "request", { mode: "clarify", question: "Which outcome?" });
    await saveTaskClassification(db, "request", { mode: "artifact" });
    expect((await getTaskClassification(db, "request"))?.mode).toBe("clarify");
    await db.transaction((q) =>
      resolveTaskClassificationSteps(q, {
        taskKey: "request",
        itemId: "placeholder",
        context: "Change both children.",
      }),
    );
  });
  await withHomeStore(home, async (reopened) => {
    expect(await getTaskClassification(reopened, "request")).toEqual({
      mode: "code",
      redirect: { taskKey: "resolved:request", itemId: "placeholder" },
    });
    expect(await getTaskClassification(reopened, "resolved:request")).toEqual({
      mode: "code",
      context: "Change both children.",
      sourceItemId: "placeholder",
    });
  });
});
