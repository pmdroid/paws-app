import { expect, test } from "bun:test";
import { ensureLinearSession, getTaskClassification, listOutbox } from "../src/db";
import { createTaskPlanner } from "../src/loop";
import { tempStore } from "./pglite";

async function planOnce(reply: string) {
  const { db, close } = await tempStore();
  await ensureLinearSession(db, { sessionId: "session" });
  let runs = 0;
  const planner = createTaskPlanner({
    store: db,
    helper: async () => {
      runs++;
      return JSON.parse(reply);
    },
  });
  const plan = () =>
    planner.plan({ taskKey: "task", sessionId: "session", request: async () => "Fix the build." });
  return { db, close, plan, runs: () => runs };
}

test("a classification with what it understood posts one Linear thought and stores no sentence", async () => {
  const sentence = "I understand this as a request to fix the failing build.";
  const { db, close, plan, runs } = await planOnce(
    JSON.stringify({ mode: "code", understood: sentence }),
  );
  try {
    expect(await plan()).toEqual({ mode: "code" });
    expect(await plan()).toEqual({ mode: "code" });
    expect(runs()).toBe(1);
    expect(await getTaskClassification(db, "task")).toEqual({ mode: "code" });
    const rows = await listOutbox(db, "session");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target: "linear",
      op: "activity",
      orderingKey: "session",
      idempotencyKey: "understood:task",
      payload: { sessionId: "session", kind: "thought", body: sentence },
    });
  } finally {
    await close();
  }
});

test("a classification without what it understood posts nothing", async () => {
  const { db, close, plan } = await planOnce(JSON.stringify({ mode: "answer" }));
  try {
    expect(await plan()).toEqual({ mode: "answer" });
    expect(await listOutbox(db, "session")).toEqual([]);
  } finally {
    await close();
  }
});
