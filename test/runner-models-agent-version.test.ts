import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  bindAgentAccount,
  createAgentAccount,
  putWorkspaceUser,
  recordRunnerAgentsSteps,
  syncWorkspaceMember,
} from "../src/db";
import { createRunnerModels } from "../src/runner-models";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { sqlRows, tempStore } from "./pglite";
import { currentRunnerHost, reportFixtureBindings, seed, seedCredential } from "./pglite-fixtures";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function codexRunner() {
  const { db, close } = await tempStore();
  closers.push(close);
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "version-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = workspaceId(),
    runnerId = workspaceId();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspace, linearOrganizationId: workspace, name: "Version", createdAt: now }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: workspace,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: runnerId,
        workspaceId: workspace,
        ownerUserId: userId,
        name: "pascal-paws",
        status: "active",
        createdAt: now,
        lastSeenAt: now,
      }),
    (q) => currentRunnerHost(q, runnerId, now),
  );
  const account = await createAgentAccount(db, {
    workspaceId: workspace,
    ownerUserId: userId,
    agent: "codex",
    label: "codex",
    now,
  });
  await seedCredential(db, account.id, "codex", now);
  await bindAgentAccount(db, {
    workspaceId: workspace,
    userId,
    accountId: account.id,
    runnerId,
    now,
  });
  await reportFixtureBindings(db, workspace, runnerId, now);
  const work = createRunnerWork({
    store: db,
    keyId: "version",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const models = createRunnerModels({ store: db, work, now: () => now });
  const probes = async () =>
    (await sqlRows<{ model: string }>(db, "SELECT model FROM agent_model_probe")).length;
  return {
    probes,
    stored: () =>
      sqlRows<{ model: string; agent_version: string | null }>(
        db,
        "SELECT model, agent_version FROM agent_model_catalog",
      ),
    reports: (version: string) =>
      db.run((q) =>
        recordRunnerAgentsSteps(q, runnerId, [{ agent: "codex", version, status: "current" }], now),
      ),
    later: (ms: number) => {
      now += ms;
      return seed(db, (q) =>
        q.orm.update(q.t.runner).set({ lastSeenAt: now }).where(eq(q.t.runner.id, runnerId)),
      );
    },
    async probeAnswered() {
      const before = await probes();
      await models.refresh();
      expect(await probes()).toBe(before + 1);
      const [probe] = await sqlRows<{ command_id: string }>(
        db,
        "SELECT command_id FROM agent_model_probe WHERE finished_at IS NULL",
      );
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerHealthResult).values({
          commandId: probe!.command_id,
          runnerId,
          resultJson: JSON.stringify({
            executionId: workspaceId(),
            commandId: probe!.command_id,
            role: "reviewer",
            stopReason: "end_turn",
            timedOut: false,
            cancelled: false,
            authRequired: false,
            agentExited: true,
            identity: { session: "s", model: "gpt-6.1-sol", provider: "openai" },
            models: [{ id: "gpt-6.1-sol", name: "6.1 Sol" }],
          }),
          receivedAt: now,
        }),
      );
      await models.refresh();
    },
    refresh: () => models.refresh(),
  };
}

const minutes = 11 * 60_000;
const hours = 6 * 60 * 60_000;

test("a catalog probed under an older agent version is due again once the runner reports a new one", async () => {
  const runner = await codexRunner();
  await runner.reports("2.1.1");
  await runner.probeAnswered();
  expect(await runner.stored()).toEqual([{ model: "", agent_version: "2.1.1" }]);
  await runner.later(minutes);
  await runner.refresh();
  expect(await runner.probes()).toBe(1);

  await runner.reports("2.12.1");
  await runner.probeAnswered();
  expect(await runner.stored()).toEqual([{ model: "", agent_version: "2.12.1" }]);
  await runner.later(minutes);
  await runner.refresh();
  expect(await runner.probes()).toBe(2);
});

test("a catalog saved without an agent version waits out the usual six hours", async () => {
  const runner = await codexRunner();
  await runner.probeAnswered();
  expect(await runner.stored()).toEqual([{ model: "", agent_version: null }]);
  await runner.reports("2.12.1");
  await runner.later(minutes);
  await runner.refresh();
  expect(await runner.probes()).toBe(1);
  await runner.later(hours);
  await runner.probeAnswered();
  expect(await runner.stored()).toEqual([{ model: "", agent_version: "2.12.1" }]);
});
