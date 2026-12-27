import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  insertIssueVmSteps,
  listOutbox,
  modelsNotProbedReason,
  setIssueVmRunnerSteps,
  syncSteps,
  updateLiveIssueVmStateSteps,
  type ItemRunnerVerdict,
  type Q,
} from "../src/db";
import { itemIssueVmStatusSteps } from "../src/issue-vm";
import { reportIssueVmPhaseSteps } from "../src/loop";
import { itemRunnersSteps } from "../src/loop/issue-vm-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

test("a connected issue VM shows the scheduler's wait and announces the agent only at dispatch", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const vmRunner = await pair("own-vm", 1, null);
    let rejection: string | null = modelsNotProbedReason("claude");
    const runners: Record<string, () => ItemRunnerVerdict[]> = {
      busy: () => [{ id: vmRunner, name: "own-vm", rejection: null, hostConfig: null }],
      a: () => [{ id: vmRunner, name: "own-vm", rejection, hostConfig: null }],
    };
    const pass = (placed = false) =>
      dispatch(db, {
        now: NOW,
        ...(placed
          ? {
              issueVm: (_q: Q, itemId: string) =>
                syncSteps(() => (itemId === "a" ? { runnerId: vmRunner } : null)),
            }
          : {}),
        admission: workspaceAdmission(db),
        itemRunners: (_q: Q, itemId: string) =>
          syncSteps(() => ({
            repository: REPOSITORY,
            agent: "claude",
            runners: runners[itemId]!(),
          })),
      });
    const status = () => db.run((q) => itemIssueVmStatusSteps(q, "a", NOW));
    const poll = async () => {
      for (let i = 0; i < 3; i++) await db.transaction((q) => reportIssueVmPhaseSteps(q, "a", NOW));
      return status();
    };
    const thoughts = async () =>
      (await listOutbox(db, "session-a")).flatMap(({ payload }) => {
        const { kind, body } = payload as { kind?: string; body?: string };
        return kind === "thought" && body ? [body] : [];
      });

    await queue("busy");
    expect(await pass()).toEqual(["busy"]);
    await queue("a");
    const vmId = await db.run(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "a",
        provider: "boat",
        now: NOW,
      });
      yield* setIssueVmRunnerSteps(q, { id, runnerId: vmRunner });
      yield* updateLiveIssueVmStateSteps(q, { id, state: "asleep", now: NOW });
      return id;
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({ operation: "wake", want: "awake" })
        .where(eq(q.t.issueVm.id, vmId)),
    );
    expect((await poll()).phase?.phase).toBe("waking");

    await seed(db, (q) =>
      q.orm.update(q.t.issueVm).set({ operation: null }).where(eq(q.t.issueVm.id, vmId)),
    );
    await db.run((q) => updateLiveIssueVmStateSteps(q, { id: vmId, state: "awake", now: NOW }));
    expect(await pass()).toEqual([]);
    expect((await poll()).phase).toMatchObject({
      phase: "online",
      detail: "Its issue VM is online: checking the agent's models.",
    });

    rejection = null;
    expect(await pass()).toEqual([]);
    expect((await poll()).phase).toMatchObject({
      phase: "online",
      detail: "Its issue VM is online: waiting for its slot to free up.",
    });
    expect(await thoughts()).not.toContain("The issue VM is ready; starting the agent.");

    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, "busy")),
    );
    expect(await pass(true)).toEqual(["a"]);
    expect((await poll()).phase).toMatchObject({ phase: "ready" });
    expect(await pass(true)).toEqual([]);
    expect((await poll()).phase).toMatchObject({ phase: "ready" });

    expect(await thoughts()).toEqual([
      "Its issue VM is online: checking the agent's models.",
      "Its issue VM is online: waiting for its slot to free up.",
      "The issue VM is ready; starting the agent.",
    ]);
  } finally {
    await close();
  }
});

for (const [mode, result] of [
  ["answer", null],
  ["code", null],
  ["code", "model unavailable"],
] as const)
  test(`an awake VM waits for its Codex probe only for code work (${mode}, ${result ?? "ready"})`, async () => {
    const { db, close } = await tempStore();
    try {
      const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
      const runnerId = await pair("own-vm", 1, null);
      await queue("work");
      await seed(db, (q) => q.orm.insert(q.t.workItemTask).values({ itemId: "work", mode }));
      await db.run(function* (q) {
        const id = yield* insertIssueVmSteps(q, {
          workspaceId: workspace.id,
          memberUserId: userId,
          itemId: "work",
          provider: "boat",
          now: NOW,
        });
        yield* setIssueVmRunnerSteps(q, { id, runnerId });
        yield* updateLiveIssueVmStateSteps(q, { id, state: "awake", now: NOW });
      });
      let refusal: string | null = modelsNotProbedReason("codex");
      const state = {
        repositoryAdmissions: new Map(),
        now: () => NOW,
        admissionProfilesSteps: () =>
          syncSteps(
            () =>
              ({
                implementer: { agent: "claude", model: null },
                reviewer: { agent: "codex", model: "review-model" },
              }) as const,
          ),
      };
      const pass = () =>
        dispatch(db, {
          now: NOW,
          admission: workspaceAdmission(db),
          issueVm: () => syncSteps(() => ({ runnerId })),
          itemRunners: (q, itemId) =>
            itemRunnersSteps(
              state,
              q,
              itemId,
              (_, __, profile) =>
                syncSteps(() => ({
                  agent: profile.agent,
                  repository: REPOSITORY,
                  runners: [
                    {
                      id: runnerId,
                      name: "own-vm",
                      hostConfig: null,
                      rejection: profile.role === "reviewer" ? refusal : null,
                    },
                  ],
                })),
              {} as never,
              new Map(),
            ),
        });
      if (mode === "code") {
        expect(await pass()).toEqual([]);
        expect(await pass()).toEqual([]);
        refusal = result;
      }
      expect(await pass()).toEqual(["work"]);
      expect(await pass()).toEqual([]);
    } finally {
      await close();
    }
  });
