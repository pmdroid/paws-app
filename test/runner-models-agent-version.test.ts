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
import { setJournalSink } from "../src/journal";
import { createRunnerModels } from "../src/runner-models";
import { resolveRunnerAccountSteps } from "../src/runner-placement";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { sqlRows, tempStore } from "./pglite";
import { currentRunnerHost, reportFixtureBindings, seed, seedCredential } from "./pglite-fixtures";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function modelRunner(agent: "codex" | "opencode" = "codex", initial = ["gpt-6.1-sol"]) {
  let ids = initial;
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
    agent,
    label: agent,
    now,
  });
  await seedCredential(db, account.id, agent, now);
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
  let configured: string | null = null;
  const models = createRunnerModels({
    store: db,
    work,
    now: () => now,
    defaultProfiles: () => ({
      implementer: { agent, model: configured },
      reviewer: { agent: "claude", model: null },
    }),
  });
  const later = (ms: number) => {
    now += ms;
    return seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: now }).where(eq(q.t.runner.id, runnerId)),
    );
  };
  const probes = async () =>
    (await sqlRows<{ model: string }>(db, "SELECT model FROM agent_model_probe")).length;
  return {
    probes,
    offer(next: string[]) {
      ids = next;
    },
    pick(model: string) {
      configured = model;
    },
    catalog: () => models.read({ workspaceId: workspace, userId }),
    usage: (model: string, age: number, resolvedModel: string | null) =>
      seed(db, (q) =>
        q.orm.insert(q.t.runnerExecutionUsage).values({
          commandId: workspaceId(),
          runnerId,
          ownerUserId: userId,
          agent,
          model,
          resolvedModel,
          role: "implementer",
          purpose: "work",
          startedAt: now - age,
          endedAt: now - age + 1,
        }),
      ),
    stored: () =>
      sqlRows<{ model: string; agent_version: string | null }>(
        db,
        "SELECT model, agent_version FROM agent_model_catalog ORDER BY model DESC",
      ),
    reports: (version: string) =>
      db.run((q) =>
        recordRunnerAgentsSteps(q, runnerId, [{ agent, version, status: "current" }], now),
      ),
    later,
    async probeAnswered(model = "", failure?: string | null) {
      await models.refresh();
      const [probe] = await sqlRows<{ command_id: string; model: string }>(
        db,
        "SELECT command_id, model FROM agent_model_probe WHERE finished_at IS NULL",
      );
      expect(probe?.model).toBe(model);
      if (failure === null) {
        await later(121_000);
        await models.refresh();
        return;
      }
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
            identity: { session: "s", model: model || ids[0]!, provider: "openai" },
            models: ids.map((id) => ({ id, name: id })),
            efforts: [{ id: "high", name: "High" }],
            ...(failure ? { errorMessage: failure } : {}),
          }),
          receivedAt: now,
        }),
      );
      await models.refresh();
    },
    refresh: () => models.refresh(),
    refusal: (model: string | null = null) =>
      db.run((q) =>
        resolveRunnerAccountSteps(q, { id: runnerId }, workspace, {
          agent,
          model,
          purpose: "work",
          at: now,
        }),
      ),
  };
}

const minutes = 11 * 60_000;
const hours = 6 * 60 * 60_000;

test("a catalog probed under an older agent version is due again once the runner reports a new one", async () => {
  const runner = await modelRunner();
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

test("a new agent version is probed at once, and its failed probe waits ten minutes", async () => {
  const minute = 60_000;
  const runner = await modelRunner("codex", ["gpt-6-luna", "gpt-6.2-sol"]);
  runner.pick("gpt-6.2-sol");
  await runner.reports("0.118.1");
  await runner.probeAnswered();
  await runner.probeAnswered("gpt-6.2-sol");
  await runner.later(minute);
  await runner.reports("0.118.1");
  await runner.refresh();
  expect(await runner.probes()).toBe(2);

  await runner.reports("0.119.2");
  await runner.probeAnswered("", "No space left on device");
  await runner.probeAnswered("gpt-6.2-sol", "No space left on device");
  await runner.later(9 * minute);
  await runner.reports("0.119.2");
  await runner.refresh();
  expect(await runner.probes()).toBe(4);
  await runner.later(minute);
  await runner.probeAnswered();
  await runner.probeAnswered("gpt-6.2-sol");
  expect(await runner.stored()).toEqual([
    { model: "gpt-6.2-sol", agent_version: "0.119.2" },
    { model: "", agent_version: "0.119.2" },
  ]);
  await runner.refresh();
  expect(await runner.probes()).toBe(6);
});

test("a catalog saved without an agent version waits out the usual six hours", async () => {
  const runner = await modelRunner();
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

test("OpenCode probes configured and recent models daily and refreshes the header every six hours", async () => {
  const ids = Array.from({ length: 85 }, (_, i) => `provider/model-${i}`);
  const configured = ids[1]!,
    used = ids[3]!,
    selected = ids[5]!;
  const runner = await modelRunner("opencode", ids);
  runner.pick(configured);
  await runner.usage(ids[2]!, 4 * hours, used);
  await runner.usage(ids[4]!, 29 * hours, null);

  await runner.probeAnswered();
  await runner.probeAnswered(configured);
  await runner.probeAnswered(used);
  await runner.refresh();
  expect(await runner.probes()).toBe(3);
  const catalog = (await runner.catalog()).find(({ agent }) => agent === "opencode");
  expect(catalog?.models).toHaveLength(85);
  expect(catalog?.models.find(({ id }) => id === selected)?.efforts).toBeNull();

  await runner.later(hours);
  await runner.probeAnswered();
  await runner.refresh();
  expect(await runner.probes()).toBe(4);
  await runner.later(3 * hours);
  await runner.probeAnswered();
  await runner.probeAnswered(configured);
  await runner.probeAnswered(used);
  await runner.refresh();
  expect(await runner.probes()).toBe(7);

  runner.pick(selected);
  await runner.probeAnswered(selected);
  await runner.refresh();
  expect(await runner.probes()).toBe(8);
});

test("three failed probes in a row journal once and name the last error until a catalog saves", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  const runner = await modelRunner();
  await runner.reports("2.1.1");
  const failing = () => lines.filter((line) => line.startsWith("model_probe_failing"));
  const refusal = async () => JSON.stringify(await runner.refusal());
  const notProbed = "codex models are not probed yet on this runner";

  await runner.probeAnswered("", null);
  await runner.later(minutes);
  await runner.probeAnswered("", "No space left on device");
  await runner.later(minutes);
  expect(failing()).toEqual([]);
  expect(await refusal()).toContain(notProbed);
  expect(await refusal()).not.toContain("probes failed");

  await runner.probeAnswered("", "No space left on device");
  expect(failing()).toEqual(["model_probe_failing runner=pascal-paws agent=codex"]);
  expect(await refusal()).toContain(
    `${notProbed}; the last 3 probes failed: No space left on device`,
  );

  await runner.later(minutes);
  await runner.probeAnswered("", null);
  expect(failing()).toHaveLength(1);
  expect(await refusal()).toContain(
    `${notProbed}; the last 3 probes failed: no result before the probe expired`,
  );

  await runner.later(minutes);
  await runner.probeAnswered();
  expect(await runner.stored()).toEqual([{ model: "", agent_version: "2.1.1" }]);
  expect(await refusal()).not.toContain("probes failed");
  expect(failing()).toHaveLength(1);
});

test("a list lacking a model in use is probed again ten minutes after the last header probe", async () => {
  const runner = await modelRunner("codex", ["gpt-6-luna", "gpt-5.6-luna"]);
  runner.pick("gpt-6.2-sol");
  await runner.probeAnswered();
  expect(JSON.stringify(await runner.refusal("gpt-6.2-sol"))).toContain(
    "codex doesn't offer gpt-6.2-sol",
  );
  await runner.later(9 * 60_000);
  await runner.refresh();
  expect(await runner.probes()).toBe(1);

  runner.offer(["gpt-6-luna", "gpt-6.2-sol"]);
  await runner.later(60_000);
  await runner.probeAnswered();
  await runner.probeAnswered("gpt-6.2-sol");
  expect(await runner.refusal("gpt-6.2-sol")).not.toHaveProperty("reason");
});

test("a list with every model in use is not probed again before six hours", async () => {
  const runner = await modelRunner("codex", ["gpt-6-luna", "gpt-6.2-sol"]);
  runner.pick("sol");
  await runner.probeAnswered();
  await runner.probeAnswered("gpt-6.2-sol");
  await runner.later(hours - 60_000);
  await runner.refresh();
  expect(await runner.probes()).toBe(2);
  await runner.later(60_000);
  await runner.probeAnswered();
});
