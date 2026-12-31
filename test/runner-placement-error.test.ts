import { followTurn } from "./followed-turn";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { expect, test } from "bun:test";
import { beginImplementRun, insertQueuedItem, runnerNameSteps } from "../src/db";
import { createRunnerWork } from "../src/runner-work";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerHealth } from "../src/runner-health";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { eq } from "drizzle-orm";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

test("unavailable placement names the saved agent and why no runner can take it", async () => {
  const { db, close } = await tempStore();
  try {
    const queued = await insertQueuedItem(db, { id: "unavailable-agent" });
    const { item, run } = await beginImplementRun(db, queued.id, Date.now());
    const work = createRunnerWork({
      store: db,
      eventKey: Buffer.alloc(32, 7),
    });
    const backend = createRemoteAgentRunner({
      store: db,
      instanceId: await runnerFixtureInstance(db),
      work,
      results: createRunnerResults({ store: db, work }),
      health: createRunnerHealth({ store: db, work }),
      fetchCandidate: async () => {
        throw new Error("Unavailable placement must not fetch a candidate");
      },
    });
    await expect(
      followTurn(
        backend,
        item.id,
      )({
        itemId: item.id,
        runId: run.id,
        role: "implementer",
        profile: { agent: "opencode", model: "opencode/model" },
        pawsRoot: "/unused",
        worktreePath: "/unused",
        prompt: "Continue",
      }),
    ).rejects.toThrow(
      "No available runner can access this task's repository with agent opencode (no runners in the task workspace)",
    );
  } finally {
    await close();
  }
});

test("a runner removed after selection has no display name", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair } = await workspaceWithRunners(db);
    const id = await pair("gone");
    const name = () => db.run((q) => runnerNameSteps(q, id));
    expect(await name()).toBe("gone");
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ status: "revoked" }).where(eq(q.t.runner.id, id)),
    );
    expect(await name()).toBeNull();
  } finally {
    await close();
  }
});
