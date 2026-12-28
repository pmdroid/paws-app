import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AgentProfile, AgentProfiles } from "../src/config";
import {
  insertIssueVmSteps,
  issueVmByIdSteps,
  issueVmItemAgentsSteps,
  setIssueVmRunnerSteps,
  syncSteps,
  type ProbeProfile,
} from "../src/db";
import {
  placeAndReportIssueVmSteps,
  type AdmissionProfiles,
  type IssueVmPlacementState,
} from "../src/loop/issue-vm-placement";
import { createRunnerModels } from "../src/runner-models";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { sqlRows, tempStore } from "./pglite";
import { seed, signInFixtureRunner } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const MODELS: Record<string, string[]> = {
  claude: ["sonnet", "opus"],
  codex: ["gpt-6-luna", "gpt-6.2-sol"],
};
const OPUS: ProbeProfile = { agent: "claude", model: "opus" };
const SOL: ProbeProfile = { agent: "codex", model: "gpt-6.2-sol" };

async function newRunner() {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  let now = NOW;
  const runnerId = await pair("issue-vm", 1, null);
  await signInFixtureRunner(db, runnerId, "codex");
  const work = createRunnerWork({
    store: db,
    now: () => now,
    eventKey: Buffer.alloc(32),
  });
  const models = createRunnerModels({
    store: db,
    work,
    now: () => now,
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerExecutionUsage).values(
      [OPUS, SOL].map(({ agent, model }) => ({
        commandId: workspaceId(),
        runnerId,
        ownerUserId: userId,
        agent,
        model,
        role: "implementer" as const,
        purpose: "work" as const,
        startedAt: NOW - 1,
        endedAt: NOW,
      })),
    ),
  );
  return {
    async waits(itemId: string, probeProfiles?: ProbeProfile[], createdAt = NOW) {
      await queue(itemId);
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ createdAt }).where(eq(q.t.workItem.id, itemId)),
      );
      await db.transaction(function* (q) {
        const id = yield* insertIssueVmSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId,
          provider: "host",
          spec: {
            vcpus: 4,
            memoryGb: 8,
            diskGb: null,
            packages: [],
            probeAgent: "claude",
            ...(probeProfiles ? { probeProfiles } : {}),
          },
          now: NOW,
        });
        yield* setIssueVmRunnerSteps(q, { id, runnerId });
      });
    },
    async starts(itemId: string, implementer: ProbeProfile, reviewer: ProbeProfile) {
      const runId = `run-${itemId}`;
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.run).values({
            id: runId,
            itemId,
            kind: "implement",
            agent: "claude",
            status: "active",
            createdAt: NOW,
            updatedAt: NOW,
          }),
        (q) =>
          q.orm.insert(q.t.runProfile).values({
            runId,
            snapshot: { profiles: { implementer, reviewer } },
            updatedAt: NOW,
          }),
        (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ currentRunId: runId })
            .where(eq(q.t.workItem.id, itemId)),
      );
    },
    async probes(count: number, fails: string[] = []) {
      const order: string[] = [];
      for (let i = 0; i < count; i++) {
        await models.refresh();
        const open = await sqlRows<{ command_id: string; agent: string; model: string }>(
          db,
          "SELECT command_id, agent, model FROM agent_model_probe WHERE finished_at IS NULL",
        );
        if (!open.length) break;
        expect(open).toHaveLength(1);
        const { command_id: commandId, agent, model } = open[0]!;
        const name = `${agent} ${model || "default"}`;
        order.push(name);
        now += 1_000;
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerHealthResult).values({
            commandId,
            runnerId,
            resultJson: JSON.stringify({
              executionId: workspaceId(),
              commandId,
              role: "reviewer",
              stopReason: "end_turn",
              timedOut: false,
              cancelled: false,
              authRequired: false,
              agentExited: true,
              identity: { session: "s", model: model || MODELS[agent]![0]!, provider: agent },
              models: MODELS[agent]!.map((id) => ({ id, name: id })),
              efforts: [{ id: "high", name: "High" }],
              ...(fails.includes(name) ? { errorMessage: "No space left on device" } : {}),
            }),
            receivedAt: now,
          }),
        );
      }
      return order;
    },
  };
}

test("a waiting item's agents list their models before any other probe runs", async () => {
  const runner = await newRunner();
  await runner.waits("one", [OPUS, SOL]);
  expect(await runner.probes(9)).toEqual([
    "claude default",
    "codex default",
    "claude opus",
    "codex gpt-6.2-sol",
  ]);
});

test("a role's effort needs its model's probe, unless the default probe covers it", async () => {
  const runner = await newRunner();
  await runner.waits("one", [
    { ...OPUS, effort: "high" },
    { ...SOL, model: "gpt-6-luna", effort: "high" },
  ]);
  expect(await runner.probes(9)).toEqual([
    "claude default",
    "claude opus",
    "codex default",
    "codex gpt-6.2-sol",
  ]);
});

test("a failed needed probe doesn't hold back the next needed one", async () => {
  const runner = await newRunner();
  await runner.waits("one", [OPUS, SOL]);
  expect(await runner.probes(9, ["claude default"])).toEqual([
    "claude default",
    "codex default",
    "codex gpt-6.2-sol",
  ]);
});

test("the oldest waiting item goes first, with its run's saved profiles last", async () => {
  const runner = await newRunner();
  await runner.waits("newer", [OPUS, SOL], NOW + 1);
  await runner.waits("older", [OPUS, SOL]);
  await runner.starts("older", { ...SOL, effort: "high" }, OPUS);
  expect(await runner.probes(9)).toEqual([
    "claude default",
    "codex default",
    "codex gpt-6.2-sol",
    "claude opus",
  ]);
});

test("a restarted item's new VM ignores the order of the run before it", async () => {
  const runner = await newRunner();
  await runner.waits("one", [SOL, SOL]);
  await runner.starts("one", { ...OPUS, model: "sonnet", effort: "high" }, OPUS);
  expect((await runner.probes(9)).slice(0, 2)).toEqual(["codex default", "claude default"]);
});

test("a VM without saved profiles probes only its agent's models", async () => {
  const runner = await newRunner();
  await runner.waits("one");
  expect(await runner.probes(9)).toEqual(["claude default", "claude opus"]);
});

test("a VM probes the agents of its item's run after its item changed them", async () => {
  const runner = await newRunner();
  await runner.waits("one", [OPUS, OPUS]);
  expect(await runner.probes(9)).toEqual(["claude default", "claude opus"]);
  await runner.starts("one", OPUS, SOL);
  expect(await runner.probes(9)).toEqual(["codex default", "codex gpt-6.2-sol"]);
});

test("a waiting item's changed agents replace the ones its VM was made for", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const runnerId = await pair("issue-vm", 1, null);
  await queue("one");
  const vmId = await db.transaction(function* (q) {
    const id = yield* insertIssueVmSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: "one",
      provider: "host",
      spec: {
        vcpus: 4,
        memoryGb: 8,
        diskGb: null,
        packages: ["jq"],
        probeAgent: "claude",
        probeProfiles: [OPUS, OPUS],
      },
      now: NOW,
    });
    yield* setIssueVmRunnerSteps(q, { id, runnerId });
    return id;
  });
  let profiles: AdmissionProfiles = {
    implementer: { agent: "codex", model: "gpt-6.2-sol" },
    reviewer: { agent: "claude", model: "opus" },
    refusedRoute: { agent: "opencode", model: null },
  };
  const state = {
    now: () => NOW,
    repositoryAdmissions: new Map(),
    admissionProfilesSteps: () => syncSteps(() => profiles),
    options: { issueVm: () => syncSteps(() => null) },
  } as unknown as IssueVmPlacementState;
  const place = () => db.transaction((q) => placeAndReportIssueVmSteps(state, q, "one"));
  const saved = async () => ({
    spec: (await db.run((q) => issueVmByIdSteps(q, vmId)))?.spec,
    agents: [...(await db.run((q) => issueVmItemAgentsSteps(q, runnerId)))!],
  });
  await place();
  expect(await saved()).toEqual({
    spec: {
      vcpus: 4,
      memoryGb: 8,
      diskGb: null,
      packages: ["jq"],
      probeAgent: "codex",
      probeProfiles: [SOL, OPUS, { agent: "opencode", model: null }],
    },
    agents: ["codex", "claude", "opencode"],
  });
  profiles = { implementer: { agent: "claude", model: "opus" }, reviewer: OPUS as AgentProfile };
  await place();
  expect((await saved()).agents).toEqual(["claude"]);
});

test("a new VM is placed with what both roles need, the implementer first", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  const { queue } = await workspaceWithRunners(db);
  await queue("one");
  const profiles: AgentProfiles = {
    implementer: { agent: "claude", model: "opus", effort: "high" },
    reviewer: { agent: "codex", model: "gpt-6.2-sol" },
  };
  const asked: unknown[] = [];
  const state = {
    now: () => NOW,
    repositoryAdmissions: new Map(),
    admissionProfilesSteps: () => syncSteps(() => profiles),
    options: {
      issueVm: (_q: unknown, _id: string, _now: number, options: unknown) =>
        syncSteps(() => {
          asked.push(options);
          return { wait: "Waiting for its issue VM" };
        }),
    },
  } as unknown as IssueVmPlacementState;
  await db.transaction((q) => placeAndReportIssueVmSteps(state, q, "one"));
  expect(asked).toEqual([
    { probeAgent: "claude", probeProfiles: [{ ...OPUS, effort: "high" }, SOL] },
  ]);
});
