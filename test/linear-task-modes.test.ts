import { expect, test } from "bun:test";
import { isTerminalWorkItemState } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  completeAnswerTaskSteps,
  getTaskMode,
  getWorkItem,
  listOutbox,
  saveTaskModeSteps,
  type Db,
} from "../src/db";
import { createLiveStatusProvider } from "../src/dashboard";
import { tempHome, withHomeStore } from "./helpers";
import { tempStore } from "./pglite";
import { postedTexts, startTestWork, testIssue } from "./start-work";

const complete = (db: Db, itemId: string, response: string) =>
  db.transaction((q) => completeAnswerTaskSteps(q, itemId, response));

test("answer mode and full prepared response survive reopen as a terminal completion", async () => {
  const home = tempHome();
  const response = "Full public answer. ".repeat(1_000);
  const item = await withHomeStore(home, async (db) => {
    const queued = await startTestWork(db, testIssue("ENG-1", { mode: "answer" }));
    await beginImplementRun(db, queued.id, 1);
    await complete(db, queued.id, response);
    return queued;
  });
  await withHomeStore(home, async (restored) => {
    expect(await getTaskMode(restored, item.id)).toBe("answer");
    expect((await getWorkItem(restored, item.id))?.state).toBe("completed");
    expect(isTerminalWorkItemState((await getWorkItem(restored, item.id))!.state)).toBe(true);
    const dashboard = await createLiveStatusProvider(restored).issues();
    expect(dashboard.issues[0]?.state).toBe("completed");
    expect((await createLiveStatusProvider(restored).issue("ENG-1"))?.runs[0]?.state).toBe("done");
    expect(await postedTexts(restored)).toEqual([
      { itemId: item.id, kind: "response", body: response },
    ]);
    const sent = await listOutbox(restored);
    expect(sent.filter((row) => row.target === "linear")).toEqual([]);
    expect(
      sent
        .filter((row) => row.op === "status")
        .map((row) => (row.payload as { update: { status: string } }).update.status),
    ).toEqual(["started", "done"]);
    await expect(applyWorkItemEvent(restored, item.id, "restart")).rejects.toThrow();
  });
});

test.each(["code", "artifact"] as const)(
  "%s cannot complete at the answer boundary",
  async (mode) => {
    const { db, close } = await tempStore();
    try {
      const item = await startTestWork(db, testIssue("ENG-1", { mode }));
      await applyWorkItemEvent(db, item.id, "dispatched");
      await expect(complete(db, item.id, "Done")).rejects.toThrow("Only answer tasks");
      expect((await getWorkItem(db, item.id))?.state).toBe("running");
      expect(await postedTexts(db)).toEqual([]);
      await expect(db.transaction((q) => saveTaskModeSteps(q, item.id, "answer"))).rejects.toThrow(
        "already selected",
      );
    } finally {
      await close();
    }
  },
);

test("Stop and empty responses cannot complete an answer task", async () => {
  const { db, close } = await tempStore();
  try {
    const item = await startTestWork(db, testIssue("ENG-1", { mode: "answer" }));
    await applyWorkItemEvent(db, item.id, "dispatched");
    await expect(complete(db, item.id, " ")).rejects.toThrow("prepared response");
    await applyWorkItemEvent(db, item.id, "cancel");
    await expect(complete(db, item.id, "Done")).rejects.toThrow("no longer running");
    expect(await postedTexts(db)).toEqual([]);
  } finally {
    await close();
  }
});
