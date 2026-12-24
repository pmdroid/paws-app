import { expect, test } from "bun:test";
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
