import { expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import { listJobs, recoverOnStartup } from "../src/db";
import { findOpenQuestion } from "../src/questions";
import { NOW } from "./runner-slot-fixture";
import { tempStore } from "./pglite";
import { vmRetry } from "./vm-retry-fixture";

for (const legacy of [false, true])
  test(`OOM retry in a new VM preserves the run across restart (legacy ${legacy})`, async () => {
    const { db, close } = await tempStore();
    try {
      const w = await vmRetry(db, legacy);
      expect(w.question.body).toContain("2 vCPU and 4 GB");
      expect(w.question.body).toContain("set a larger size first");
      expect(w.question.body).toContain(legacy ? "no checkpoint" : "checkpoint aaaaaaaa");
      const before = await w.latest();
      expect((await w.answer()).status).toBe("answered");
      expect(await w.latest()).toMatchObject({ id: before!.id, state: "deleting" });
      expect(await w.item()).toMatchObject({ state: "queued", currentRunId: w.runId });
      if (!legacy) expect((await w.item())?.checkpoint?.wipCommit).toBe("a".repeat(40));
      await w.sweep();
      expect((await w.latest())?.state).toBe("deleted");
      await w.limit(0);
      expect(await w.place()).toMatchObject({ wait: expect.stringMatching(/spend|limit|budget/i) });
      expect(await w.rows()).toHaveLength(1);
      await w.limit(50);
      const requested = legacy ? 4 : 8;
      await w.place(requested);
      await w.answer();
      await w.place(requested);
      expect(await w.rows()).toHaveLength(2);
      expect(await w.latest()).toMatchObject({ state: "creating", spec: { memoryGb: requested } });
    } finally {
      await close();
    }
  }, 60000);

test("Retry here leaves the same VM attached", async () => {
  const { db, close } = await tempStore();
  try {
    const w = await vmRetry(db);
    const before = await w.latest();
    await w.answer("Retry here");
    expect(await w.latest()).toMatchObject({ id: before!.id, state: "awake" });
  } finally {
    await close();
  }
}, 60000);

test("a retry cannot retire a VM with an unsettled command", async () => {
  const { db, close } = await tempStore();
  try {
    const w = await vmRetry(db);
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.runnerWork).set({ endedAt: null, leaseUntil: Number.MAX_SAFE_INTEGER }),
      ),
    );
    await expect(w.answer()).rejects.toThrow("The VM still has active work.");
    expect((await w.item())?.state).toBe("awaiting_input");
    expect((await w.latest())?.state).toBe("awake");
  } finally {
    await close();
  }
}, 60000);

for (const restart of [false, true])
  test(`Closeout retries the saved candidate on one new VM (restart ${restart})`, async () => {
    const { db, close } = await tempStore();
    try {
      const w = await vmRetry(db, false, true);
      const before = await w.latest();
      expect(w.question.options).toEqual(["Retry in a new VM", "Keep waiting"]);
      expect(w.question.body).toContain("checkpoint aaaaaaaa. Later changes may be lost.");
      if (restart) await recoverOnStartup(db, NOW + 2);
      expect((await w.answer()).status).toBe("answered");
      expect(await w.latest()).toMatchObject({ id: before!.id, state: "deleting" });
      expect(await w.item()).toMatchObject({
        state: "verifying",
        currentRunId: w.runId,
        checkpoint: { phase: "verifying", wipCommit: "a".repeat(40) },
      });
      expect(
        (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify && j.status === "pending"),
      ).toHaveLength(1);
      expect(await findOpenQuestion(db, w.question.sessionId)).toBeNull();
      await w.sweep();
      await w.place();
      expect(await w.rows()).toHaveLength(2);
      expect((await w.latest())?.state).toBe("creating");
    } finally {
      await close();
    }
  }, 60_000);

test("a Closeout VM with active work refuses replacement and keeps the question open", async () => {
  const { db, close } = await tempStore();
  try {
    const w = await vmRetry(db, false, true);
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.runnerWork).set({ endedAt: null, leaseUntil: Number.MAX_SAFE_INTEGER }),
      ),
    );
    await expect(w.answer()).rejects.toThrow("The VM still has active work.");
    expect((await findOpenQuestion(db, w.question.sessionId))?.id).toBe(w.question.id);
    expect((await w.item())?.state).toBe("awaiting_input");
    expect((await w.latest())?.state).toBe("awake");
  } finally {
    await close();
  }
}, 60_000);
