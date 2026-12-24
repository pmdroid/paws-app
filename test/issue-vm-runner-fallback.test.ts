import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AgentProfiles } from "../src/config";
import {
  beginImplementRun,
  insertIssueVmSteps,
  latestItemIssueVmSteps,
  recordRunnerHostStatus,
  runnerOccupancy,
  syncSteps,
  type Q,
} from "../src/db";
import { itemRunnersSteps, type IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { CURRENT_RUNNER_RELEASE, seed } from "./pglite-fixtures";
import { sqlRun, tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

for (const intake of [false, true])
  test(`an idle personal runner gets no ${intake ? "issue-VM intake item" : "new item"}`, async () => {
    const { db, close } = await tempStore();
    try {
      const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
      await pair("hetzner-01", 3, null, "none");
      await queue("item");
      if (intake)
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ brief: { issueVmIntake: true } })
            .where(eq(q.t.workItem.id, "item")),
        );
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
        options: { issueVm },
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
      expect(result).toEqual([]);
      expect((await db.run((q) => latestItemIssueVmSteps(q, "item")))?.want).toBe("awake");
    } finally {
      await close();
    }
  });

test("a new item whose owner's only runner is full asks for an issue VM", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, pass, workspace, userId } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null, "issue_vm");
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
      options: { issueVm },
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
