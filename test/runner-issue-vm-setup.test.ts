import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { RunnerSetupRequired, RunnerUnavailableError } from "../src/core";
import { insertQueuedItem, insertRun } from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement, type PlacementRequest } from "../src/runner-placement";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { runnerFixtureInstance } from "./runner-instance-fixture";

async function startWithNoRunner(canCreateIssueVm: boolean): Promise<unknown> {
  const { db: store, close } = await tempStore();
  try {
    const now = Date.now();
    const item = await insertQueuedItem(store, { id: "item", now });
    const run = await insertRun(store, { itemId: item.id, now, status: "active" });
    await seed(store, (q) => q.orm.update(q.t.workItem).set({ currentRunId: run.id }));
    const asked: PlacementRequest[] = [];
    const work = createRunnerWork({
      store,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
    });
    const backend = createRemoteAgentRunner({
      store,
      instanceId: await runnerFixtureInstance(store),
      work,
      results: createRunnerResults({ store, work }),
      health: createRunnerHealth({ store, work }),
      placement: {
        ...createRunnerPlacement({ store }),
        candidates: async () => [],
        setupNeed: async () => ({ reason: "no-runner", ownerUserId: "owner", agent: "claude" }),
        async canCreateIssueVm(request) {
          asked.push(request);
          return canCreateIssueVm;
        },
      },
      async fetchCandidate() {
        throw new Error("This fixture does not return a candidate");
      },
    });
    const error = await backend
      .forItem(item.id)({
        runId: run.id,
        role: "implementer",
        profile: { agent: "claude", model: "opus" },
        prompt: "Which shelves are empty?",
        cwd: "/nowhere",
      } as never)
      .then(
        () => null,
        (failure: unknown) => failure,
      );
    expect(asked.map(({ itemId }) => itemId)).toEqual([item.id]);
    return error;
  } finally {
    await close();
  }
}

test("work with no runner asks for a VM when Paws can make one, and asks its owner to set one up when it can't", async () => {
  const unavailable = await startWithNoRunner(true);
  expect((unavailable as Error).cause).toBeInstanceOf(RunnerUnavailableError);
  expect(await startWithNoRunner(false)).toBeInstanceOf(RunnerSetupRequired);
});
