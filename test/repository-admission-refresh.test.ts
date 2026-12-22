import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { writeAgentSettings } from "./fixture-agent-defaults";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
  syncSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../src/db";
import { loadSettings, useMemorySettings, type AgentProfiles } from "../src/config";
import { createFakeTracker } from "../src/linear";
import { Orchestrator } from "../src/loop";
import { parseRepositoryConfig } from "../src/repository-config";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const { db, close } = await tempStore();
  const root = tempHome();
  const settings = useMemorySettings(root);
  cleanups.push(async () => {
    settings.release();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  await writeAgentSettings(root, {
    defaults: {
      implementer: { agent: "claude", model: "opus" },
      reviewer: { agent: "codex", model: "gpt" },
    },
  });
  const clock = new FakeClock(1000);
  let reads = 0;
  const orchestrator = new Orchestrator({
    tracker: createFakeTracker(),
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    readRepositoryConfig: async () => {
      reads += 1;
      return parseRepositoryConfig(
        "version: 1\nagents:\n  implementer: { agent: opencode, model: deepseek }\n",
      );
    },
    repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile),
    itemRunners: () => syncSteps(() => null),
  });
  const item = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  await bindWorkItemRepository(db, item.id, {
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://github.com/acme/widgets.git",
  });
  const internal = orchestrator as unknown as {
    readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
    readRunRepositoryConfig(item: WorkItemRecord): Promise<unknown>;
    admissionProfilesSteps(
      q: Q,
      item: WorkItemRecord,
      config: unknown,
    ): Steps<AgentProfiles | undefined>;
  };
  const current = async () => (await getWorkItem(db, item.id))!;
  return {
    clock,
    reads: () => reads,
    admit: async () => internal.readRepositoryAdmission(await current()),
    runConfig: async () => internal.readRunRepositoryConfig(await current()),
    profiles: async () => {
      const queued = await current();
      return db.run((q) => internal.admissionProfilesSteps(q, queued, loadSettings(root)));
    },
  };
}

test("an expired repository answer keeps admitting the item while Paws reads it again", async () => {
  const f = await fixture();
  await f.admit();
  expect(f.reads()).toBe(1);
  f.clock.advance(61_000);
  expect((await f.profiles())?.implementer).toEqual({ agent: "opencode", model: "deepseek" });
  await waitFor(() => f.reads() === 2, { what: "the repository settings read again" });
});

test("a run start reads the repository settings again once the answer has expired", async () => {
  const f = await fixture();
  await f.admit();
  await f.runConfig();
  expect(f.reads()).toBe(1);
  await f.admit();
  f.clock.advance(61_000);
  await f.runConfig();
  expect(f.reads()).toBe(3);
});
