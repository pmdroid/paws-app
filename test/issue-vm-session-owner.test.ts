import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AgentProfiles } from "../src/config";
import { getWorkItem, syncSteps, type Db, type Q } from "../src/db";
import { itemRunnersSteps, type IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { createRunnerPlacement, itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const profile = { agent: "claude" as const, model: null };

async function fixture(db: Db) {
  const base = await workspaceWithRunners(db);
  const placement = createRunnerPlacement({
    store: db,
    now: () => NOW,
  });
  const queueIntake = async (id: string, creatorId: string) => {
    await base.queue(id);
    const item = (await getWorkItem(db, id))!;
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ brief: { issueVmIntake: true } })
          .where(eq(q.t.workItem.id, id)),
      (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ creatorId, issueId: item.linearIssueId })
          .where(eq(q.t.linearSession.sessionId, `session-${id}`)),
    );
    return item;
  };
  const state = {
    store: db,
    options: {
      issueVm: () => syncSteps(() => ({ wait: "Waiting for its issue VM" })),
      intakePlacement: placement,
    },
    repositoryAdmissions: new Map(),
    now: () => NOW,
    admissionProfilesSteps: () =>
      syncSteps(() => ({ implementer: { agent: "claude" } }) as AgentProfiles),
  } as unknown as IssueVmPlacementState;
  const pass = () =>
    dispatch(db, {
      now: NOW,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) =>
        itemRunnersSteps(
          state,
          q,
          itemId,
          (query: Q, id: string, agent: { agent: string }, now: number) =>
            itemRunnerVerdictsSteps(query, db, { itemId: id, agent: agent.agent, now }),
          {} as never,
          new Map(),
        ),
      issueVm: () => syncSteps(() => ({ wait: "Waiting for its issue VM" })),
    });
  const preview = (id: string) =>
    db.run((q) =>
      placement.previewSteps!(q, {
        sessionId: `session-${id}`,
        purpose: "work",
        role: "implementer",
        profile,
      }),
    );
  return { ...base, state, pass, preview, queueIntake };
}

test("a preview for a session uses the session creator", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, preview, queueIntake } = await fixture(db);
    const runner = await pair("owner", 2, null);
    await queueIntake("item", "owner");
    expect((await preview("item")).map((candidate) => candidate.id)).toEqual([runner]);
  } finally {
    await close();
  }
});

test("an issue-VM item whose session has no actor does not stop another item's admission", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, pass, queueIntake } = await fixture(db);
    await pair("owner", 2, null);
    await queueIntake("stuck", "app");
    await queue("other");
    expect(await pass()).toEqual(["other"]);
    expect((await getWorkItem(db, "stuck"))?.state).toBe("queued");
  } finally {
    await close();
  }
});
