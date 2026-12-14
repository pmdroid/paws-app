import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getWorkItem, listJobs, prepareShutdown, recoverOnStartup, type Db } from "../src/db";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { runnerWorkFixture } from "./runner-work-fixture";

const resumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === "run.resume" && job.status === "pending");

test("an accepted result survives a reopen and lease expiry, and recovery reattaches to it", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, result, submit } = await f.admit(1);
    expect(await submit()).toEqual({ duplicate: false });
    await f.reopen();
    f.clock.at += 60_001;
    expect(await f.results.read(f.run.id, 1, command.id)).toEqual(result);
    await expect(submit()).rejects.toThrow();
    expect((await f.work.heartbeat(f.runnerId)).fenced).toEqual([]);
    await prepareShutdown(f.db, f.clock.at);
    const decisions = await recoverOnStartup(f.db, f.clock.at);
    expect(decisions).toEqual([
      { type: "resume", freshSession: true, checkpoint: null, reattach: true },
    ]);
    await recoverOnStartup(f.db, f.clock.at);
    expect(await resumes(f.db)).toHaveLength(1);
    expect((await resumes(f.db))[0]?.payload).not.toHaveProperty("handoff");
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    await f.work.finish(f.run.id, 1);
    await expect(f.results.read(f.run.id, 1, command.id)).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 30_000);

test("an expired execution without an accepted result follows the existing recovery path", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command } = await f.admit(1);
    f.clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
    await expect(f.results.read(f.run.id, 1, command.id)).rejects.toThrow(
      "Runner work is fenced or its lease expired.",
    );
    expect((await f.work.heartbeat(f.runnerId)).fenced).toEqual([
      { runId: f.run.id, generation: 1 },
    ]);
    expect(await recoverOnStartup(f.db, f.clock.at)).toEqual([
      { type: "resume", freshSession: true, checkpoint: null },
    ]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "recovering",
      recoveryAttempts: 1,
    });
  } finally {
    await f.close();
  }
}, 30_000);

test("a cancelled item does not consume its accepted result after expiry", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, submit } = await f.admit(1);
    await submit();
    f.clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
    await seed(f.db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, f.item.id)),
    );
    await expect(f.results.read(f.run.id, 1, command.id)).rejects.toThrow();
    expect(await recoverOnStartup(f.db, f.clock.at)).toEqual([
      { type: "resume", freshSession: true, checkpoint: null },
    ]);
  } finally {
    await f.close();
  }
}, 30_000);

test("a superseding generation fences the earlier accepted result", async () => {
  const f = await runnerWorkFixture();
  try {
    const first = await f.admit(1);
    await first.submit();
    f.clock.at += 60_001;
    const second = await f.admit(2);
    await expect(f.results.read(f.run.id, 1, first.command.id)).rejects.toThrow();
    await expect(f.results.read(f.run.id, 2, first.command.id)).rejects.toThrow();
    expect(await f.results.read(f.run.id, 2, second.command.id)).toBeNull();
    f.clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
    expect(await recoverOnStartup(f.db, f.clock.at)).toEqual([
      { type: "resume", freshSession: true, checkpoint: null },
    ]);
  } finally {
    await f.close();
  }
}, 30_000);
