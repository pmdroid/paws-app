import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { writeAgentSettings } from "./fixture-agent-defaults";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { FakeClock, type RepositoryBinding } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertQueuedItem,
  syncSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../src/db";
import { loadSettings, useMemorySettings, type AgentProfiles } from "../src/config";
import { Orchestrator } from "../src/loop";
import { parseRepositoryConfig } from "../src/repository-config";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const repositories = ["widgets", "gadgets"].map((repo) => ({
  owner: "acme",
  repo,
  remoteUrl: `https://github.com/acme/${repo}.git`,
}));

async function fixture(
  confidence: number,
  candidates: readonly RepositoryBinding[] = repositories,
) {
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
  const requests: string[] = [];
  const read: string[] = [];
  const orchestrator = new Orchestrator({
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    repositories: candidates,
    readRepositoryConfig: async (repository) => {
      read.push(repository);
      return parseRepositoryConfig(
        "version: 1\nagents:\n  implementer: { agent: opencode, model: deepseek }\n",
      );
    },
    sourceRepositorySuggestions: async (issue) => {
      requests.push(issue.externalId);
      return [{ hostname: "github.com", repositoryFullName: "acme/widgets", confidence }];
    },
    repositoryProfile: (_q, _id, _role, profile) => syncSteps(() => profile),
    itemRunners: () => syncSteps(() => null),
  });
  const item = await insertQueuedItem(db, { id: "item-1", now: 1000 });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({
      linearIssueId: null,
      issueProvider: "tracker",
      issueInstance: "main",
      issueExternalId: "issue-1",
      issueKey: "ACME-1",
    }),
  );
  const internal = orchestrator as unknown as {
    readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
    admissionProfilesSteps(
      q: Q,
      item: WorkItemRecord,
      config: unknown,
    ): Steps<AgentProfiles | undefined>;
  };
  const current = async () => (await getWorkItem(db, item.id))!;
  return {
    requests,
    read,
    admit: async () => internal.readRepositoryAdmission(await current()),
    profiles: async () => {
      const queued = await current();
      return db.run((q) => internal.admissionProfilesSteps(q, queued, loadSettings(root)));
    },
  };
}

test("a queued item with no repository hint takes the implementer from the suggested repository", async () => {
  const f = await fixture(0.9);
  await f.admit();
  expect(f.read).toEqual([expect.stringContaining("acme/widgets")]);
  expect((await f.profiles())?.implementer).toMatchObject({ agent: "opencode", model: "deepseek" });
  await f.admit();
  expect(f.requests).toEqual(["issue-1"]);
});

test("an unsure suggestion leaves the queued item on the workspace default", async () => {
  const f = await fixture(0.3);
  await f.admit();
  expect(f.read).toEqual([]);
  expect((await f.profiles())?.implementer).toMatchObject({ agent: "claude", model: "opus" });
});

test("a source is not asked about folders of this computer", async () => {
  const folders = ["local:01MAS1AN6PFM13C1SRYKEESW02", "local:01MAS1AN6PFM13C1SRYKEESW03"];
  const f = await fixture(
    0.9,
    folders.map((owner) => ({ owner, repo: "", remoteUrl: "" })),
  );
  await f.admit();
  expect(f.requests).toEqual([]);
  expect(f.read).toEqual([]);
});
