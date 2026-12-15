import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import type { AgentProfiles } from "../src/config";
import {
  beginImplementRun,
  getWorkItem,
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  recordRunnerHostStatus,
  runnerOccupancy,
  syncSteps,
  type Q,
} from "../src/db";
import { canCreateIssueVmSteps } from "../src/issue-vm";
import { itemRunnersSteps, type IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { helperRunner, type RunnerWaitState } from "../src/loop/runner-waits";
import { createRunnerHelpers } from "../src/runner-helpers";
import { createRunnerPlacement, itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { CURRENT_RUNNER_RELEASE, seed } from "./pglite-fixtures";
import { sqlRun, tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";
import { seedSettings } from "./saved-settings";

const hostOnly = (q: Q, owner: { workspaceId: string; memberUserId: string; at: number }) =>
  canCreateIssueVmSteps(q, { ...owner, providers: ["host"] });
const cases = [
  { name: "no issue VM provider is available", providers: false, perMember: null, admitted: true },
  { name: "the owner's allowance is 0", providers: true, perMember: 0, admitted: true },
  { name: "its workspace has no VM host", providers: true, perMember: null, admitted: true },
  { name: "issue VMs are on", providers: true, perMember: null, admitted: false },
  { name: "the runner is full", providers: false, perMember: null, admitted: false, full: true },
];

for (const { name, providers, perMember, admitted, full = false } of cases)
  for (const liveVm of [false, true])
    test(`an issue-VM intake item when ${name}${liveVm ? ", holding a live VM" : ""}`, async () => {
      const { db, close } = await tempStore();
      try {
        const { pair, queue, pass, workspace, userId } = await workspaceWithRunners(db);
        await pair("hetzner-01", full ? 1 : 3, null);
        if (full) {
          await queue("busy");
          expect(await pass()).toEqual(["busy"]);
        }
        await queue("item");
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ brief: { issueVmIntake: true } })
            .where(eq(q.t.workItem.id, "item")),
        );
        if (perMember !== null) await seedSettings(db, `[issue_vm]\nper_member = ${perMember}\n`);
        const insertVm = (q: Q) =>
          insertIssueVmSteps(q, {
            workspaceId: workspace.id,
            memberUserId: userId,
            itemId: "item",
            provider: "boat",
            now: NOW,
          });
        if (liveVm) await db.run(insertVm);
        const issueVm = function* (q: Q) {
          if (!(yield* latestItemIssueVmSteps(q, "item"))) yield* insertVm(q);
          return { wait: "Waiting for its issue VM" };
        };
        const state = {
          store: db,
          options: {
            issueVm,
            issueVmProvidersAvailable: () => providers,
            ...(name === "its workspace has no VM host" ? { issueVmsOn: hostOnly } : {}),
          },
          repositoryAdmissions: new Map(),
          now: () => NOW,
          admissionProfilesSteps: () =>
            syncSteps(() => ({ implementer: { agent: "claude" } }) as AgentProfiles),
        } as unknown as IssueVmPlacementState;
        const verdicts = (q: Q, itemId: string, profile: { agent: string }, now: number) =>
          itemRunnerVerdictsSteps(q, db, { itemId, agent: profile.agent, now });
        const result = await dispatch(db, {
          now: NOW,
          admission: workspaceAdmission(db),
          itemRunners: (q, itemId) =>
            itemRunnersSteps(state, q, itemId, verdicts, {} as never, new Map()),
          issueVm: (q) => issueVm(q),
        });
        expect(result).toEqual(admitted ? ["item"] : []);
        const vms = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
        expect(vms.map(({ want, releasedAt }) => [want, releasedAt])).toEqual(
          admitted ? (liveVm ? [["asleep", NOW]] : []) : [["awake", null]],
        );
      } finally {
        await close();
      }
    });

for (const providers of [false, true])
  test(`classification of an issue-VM intake item ${providers ? "waits for its VM" : "runs on a runner when issue VMs are off"}`, async () => {
    const { db, close } = await tempStore();
    try {
      const { queue } = await workspaceWithRunners(db);
      await queue("item");
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ brief: { issueVmIntake: true } })
          .where(eq(q.t.workItem.id, "item")),
      );
      const sessions: string[] = [];
      const state = {
        store: db,
        options: {
          issueVm: () => syncSteps(() => null),
          issueVmProvidersAvailable: () => providers,
          remoteExecution: {
            agentForSession: (sessionId: string) => async () => {
              sessions.push(sessionId);
            },
          },
        },
        now: () => NOW,
      } as unknown as RunnerWaitState;
      const item = (await getWorkItem(db, "item"))!;
      const run = helperRunner(state, item, "classify")!;
      const result = run({} as never).then(
        () => "ran",
        (error: Error) => error.message,
      );
      expect(await result).toBe(providers ? "Waiting for its issue VM to be created" : "ran");
      expect(sessions).toEqual(providers ? [] : ["session-item"]);
    } finally {
      await close();
    }
  });

test("a new item whose owner's only runner is full is classified there, then asks for an issue VM", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, pass, workspace, userId } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    await recordRunnerHostStatus(db, owner, { runnerVersion: CURRENT_RUNNER_RELEASE }, NOW);
    await queue("busy");
    expect(await pass()).toEqual(["busy"]);
    const { run } = await beginImplementRun(db, "busy", NOW);
    await sqlRun(
      db,
      "INSERT INTO runner_work(run_id,runner_id,workspace_id,generation,runner_fence,command_id,lease_until) VALUES(?,?,?,1,0,'busy',?)",
      [run.id, owner, workspace.id, NOW + 3_600_000],
    );
    expect(await runnerOccupancy(db, owner, NOW)).toEqual({ capacity: 1, occupied: 1 });
    await queue("item");
    const placement = createRunnerPlacement({ store: db, now: () => NOW });
    const profile = { agent: "claude" as const, model: null };
    const candidates = await placement.candidates({
      sessionId: "session-item",
      itemId: "item",
      profile,
      role: "implementer",
      purpose: "helper",
      helperPurpose: "classify",
    });
    expect(candidates.map((runner) => runner.id)).toEqual([owner]);
    const helpers = createRunnerHelpers({
      store: db,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      now: () => NOW,
    });
    await helpers.dispatch({
      runnerId: owner,
      sessionId: "session-item",
      purpose: "classify",
      profile,
      prompt: "Classify this request",
    });
    const issueVm = function* (q: Q) {
      if (!(yield* latestItemIssueVmSteps(q, "item")))
        yield* insertIssueVmSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId: "item",
          provider: "boat",
          now: NOW,
        });
      return { wait: "Waiting for its issue VM" };
    };
    const state = {
      store: db,
      options: { issueVm, issueVmProvidersAvailable: () => true },
      repositoryAdmissions: new Map(),
      now: () => NOW,
      admissionProfilesSteps: () =>
        syncSteps(() => ({ implementer: { agent: "claude" } }) as AgentProfiles),
    } as unknown as IssueVmPlacementState;
    const verdicts = (q: Q, itemId: string, agent: { agent: string }, now: number) =>
      itemRunnerVerdictsSteps(q, db, { itemId, agent: agent.agent, now });
    const admitted = await dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) =>
        itemRunnersSteps(state, q, itemId, verdicts, {} as never, new Map()),
      issueVm: (q) => issueVm(q),
    });
    expect(admitted).toEqual([]);
    expect((await db.run((q) => latestItemIssueVmSteps(q, "item")))?.want).toBe("awake");
  } finally {
    await close();
  }
});
