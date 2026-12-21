import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AgentProfiles } from "../src/config";
import { getWorkItem, syncSteps, type Db, type Q } from "../src/db";
import { createParentDelegations } from "../src/intake";
import { setJournalSink } from "../src/journal";
import { createFakeTracker } from "../src/linear";
import { itemRunnersSteps, type IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { ownerRunnerInsteadSteps } from "../src/loop/runner-waits";
import {
  PlacementUnavailableError,
  createRunnerPlacement,
  itemRunnerVerdictsSteps,
} from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const profile = { agent: "claude" as const, model: null };

async function fixture(db: Db) {
  const base = await workspaceWithRunners(db);
  const parents = createParentDelegations({
    store: db,
    tracker: createFakeTracker([]),
    lifecycle: { inspect: async () => null as never },
    resumeSession: async () => {},
    origin: "https://paws.example.test",
    now: () => NOW,
  });
  const placement = createRunnerPlacement({
    store: db,
    now: () => NOW,
    sessionActorSteps: parents.actorSteps,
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
  const releasedSubIssue = async (id: string) => {
    const item = await queueIntake(id, "app");
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.parentDelegation).values({
          delegationId: "parent-delegation",
          workspaceId: base.workspace.id,
          organizationId: "org",
          parentIssueId: "parent",
          parentIdentifier: "PAR-1",
          title: "Parent",
          sessionId: "parent-session",
          ownerUserId: base.userId,
          edges: [],
          createdAt: NOW,
          stoppedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.parentDelegationIssue).values({
          parentDelegationId: "parent-delegation",
          workspaceId: base.workspace.id,
          issueId: item.linearIssueId!,
          identifier: "PAR-2",
          title: "Child",
          position: 0,
          sessionId: `session-${id}`,
          releasedAt: NOW,
        }),
    );
  };
  const state = {
    store: db,
    options: {
      issueVm: () => syncSteps(() => ({ wait: "Waiting for its issue VM" })),
      issueVmProvidersAvailable: () => true,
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
        purpose: "helper",
        role: "implementer",
        profile,
      }),
    );
  return { ...base, state, pass, preview, queueIntake, releasedSubIssue };
}

test("a preview for a released sub-issue session offers the parent owner's runners", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, preview, releasedSubIssue } = await fixture(db);
    const runner = await pair("owner", 2, null);
    await releasedSubIssue("child");
    expect((await preview("child")).map((candidate) => candidate.id)).toEqual([runner]);
  } finally {
    await close();
  }
});

test("a preview for a session outside any parent uses the session creator", async () => {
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

test("a released sub-issue item waiting for its issue VM stays queued through 10 passes", async () => {
  const { db, close } = await tempStore();
  try {
    const { pass, releasedSubIssue } = await fixture(db);
    await releasedSubIssue("child");
    for (let tick = 0; tick < 10; tick++) expect(await pass()).toEqual([]);
    expect((await getWorkItem(db, "child"))?.state).toBe("queued");
  } finally {
    await close();
  }
});

test("a preview placement cannot authorize counts as no owner runner and is journaled", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const { state, queueIntake } = await fixture(db);
    await queueIntake("item", "app");
    const refusing = {
      ...state,
      options: {
        ...state.options,
        intakePlacement: {
          previewSteps: () =>
            syncSteps(() => {
              throw new PlacementUnavailableError(
                "Runner requester is not an active workspace member",
                { missing: "owner_missing" },
              );
            }),
        },
      },
    } as unknown as IssueVmPlacementState;
    expect(await db.transaction((q) => ownerRunnerInsteadSteps(refusing, q, "item"))).toBe(false);
    expect(lines).toEqual([
      "catch item=item operation=runner-waits.ownerRunnerInstead.preview error=Runner requester is not an active workspace member",
    ]);
  } finally {
    restore();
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
