import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getQueuePosition,
  getWorkItem,
  listWaitsSteps,
  openQuestionRowSteps,
  changeProjectControlsSteps,
  insertQueuedItem,
  recordLinearInstallation,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../src/db";
import { currentPhasesForItemsSteps } from "../src/item-phase";
import { sweepLiveness } from "../src/liveness";
import { withTrackers } from "./tracker-settings";
import { workspaceDispatchPg } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = 1_000;

async function fixture(capacity: number) {
  const { db, close } = await tempStore();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws-1", linearOrganizationId: "org-1", name: "Workspace", createdAt: 0 }),
  );
  for (const name of ["ada", "ben"])
    await putWorkspaceUser(db, {
      id: name,
      linearUserId: `${name}-linear`,
      name,
      email: `${name}@example.invalid`,
    });
  await syncWorkspaceMember(db, {
    workspaceId: "ws-1",
    userId: "ada",
    role: "admin",
    active: true,
    teamIds: [],
    now: 0,
  });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "box",
        workspaceId: "ws-1",
        ownerUserId: "ada",
        name: "box",
        status: "active",
        createdAt: 0,
        lastSeenAt: NOW,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "box", capacity }),
  );
  const queue = async (id: string, owner: string, createdAt: number) => {
    await insertQueuedItem(db, { id, now: createdAt });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: owner }).where(eq(q.t.workItem.id, id)),
    );
  };
  return { db, close, queue };
}

test("a second person's single task starts in the first round beside a large batch", async () => {
  const { db, close, queue } = await fixture(2);
  try {
    for (let index = 1; index <= 20; index += 1) await queue(`ada-${index}`, "ada", index);
    await queue("ben-1", "ben", 100);
    expect(await workspaceDispatchPg(db, { now: NOW })).toEqual(["ada-1", "ben-1"]);
    expect(await getQueuePosition(db, "ada-2")).toMatchObject({
      position: 1,
      ownerCap: null,
    });
  } finally {
    await close();
  }
});

test("two owners' tasks take turns", async () => {
  const { db, close, queue } = await fixture(4);
  try {
    for (let index = 1; index <= 3; index += 1) await queue(`ada-${index}`, "ada", index);
    for (let index = 1; index <= 3; index += 1) await queue(`ben-${index}`, "ben", 10 + index);
    expect(await workspaceDispatchPg(db, { now: NOW })).toEqual([
      "ada-1",
      "ben-1",
      "ada-2",
      "ben-2",
    ]);
  } finally {
    await close();
  }
});

test("with a cap of 3 one owner never runs more than 3 tasks while others wait", async () => {
  const { db, close, queue } = await fixture(10);
  try {
    for (let index = 1; index <= 10; index += 1) await queue(`ada-${index}`, "ada", index);
    await queue("ben-1", "ben", 100);
    await queue("ben-2", "ben", 101);
    expect(await workspaceDispatchPg(db, { now: NOW, ownerCap: 3 })).toEqual([
      "ada-1",
      "ben-1",
      "ada-2",
      "ben-2",
      "ada-3",
    ]);
    expect(await workspaceDispatchPg(db, { now: NOW + 1, ownerCap: 3 })).toEqual([]);
    expect(await getQueuePosition(db, "ada-4")).toMatchObject({
      position: 1,
      ownerCap: 3,
    });
  } finally {
    await close();
  }
});

test("without a cap one owner gets every free runner slot", async () => {
  const { db, close, queue } = await fixture(4);
  try {
    for (let index = 1; index <= 6; index += 1) await queue(`ada-${index}`, "ada", index);
    expect(await workspaceDispatchPg(db, { now: NOW })).toEqual([
      "ada-1",
      "ada-2",
      "ada-3",
      "ada-4",
    ]);
  } finally {
    await close();
  }
});

test("projects share running capacity across people and queued starts, without affecting other projects", async () => {
  const { db, close, queue } = await fixture(10);
  const a = "1ffb38ed-ff70-472a-b4fc-68ca2c52a28a",
    b = "1ffb38ed-ff70-472a-b4fc-68ca2c52a28b";
  const workspaceId = "ws-1";
  try {
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.issueSourceInstall).values({
          id: "install",
          workspaceId,
          source: "linear",
          instance: "tracker",
          state: "connected",
          accountId: "org-1",
          createdAt: 1,
          updatedAt: 1,
        }),
      (q) =>
        q.orm
          .insert(q.t.linearProjectTeam)
          .values(
            [a, b].map((projectId) => ({ workspaceId, projectId, teamId: "team", seenAt: 1 })),
          ),
    );
    await recordLinearInstallation(db, {
      organizationId: "org-1",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: "session",
      teamId: "team",
      observedAtMs: NOW,
    });
    for (const [index, projectId] of [a, a, b, b, null].entries()) {
      const id = "task-" + index;
      const user = index % 2 ? "ben" : "ada";
      await queue(id, user, index + 1);
      await seed(
        db,
        (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ issueProvider: "linear", issueExternalId: id, issueKey: id, projectId })
            .where(eq(q.t.workItem.id, id)),
        (q) =>
          q.orm.insert(q.t.workStart).values({
            itemId: id,
            workspaceId,
            idempotencyKey: id,
            mode: "code",
            proposedBy: user,
            proposedAt: 1,
            startedBy: user,
            startedAt: 1,
          }),
      );
    }
    await db.transaction(function* (q) {
      yield* changeProjectControlsSteps(q, workspaceId, "ada", { revision: 0, ceiling: 2 });
      yield* changeProjectControlsSteps(q, workspaceId, "ada", {
        revision: 1,
        projectId: a,
        override: { timing: null, runningLimit: 1 },
      });
    });
    const rounds = await Promise.all([
      workspaceDispatchPg(db, { now: NOW }),
      workspaceDispatchPg(withTrackers(db), { now: NOW + 1 }),
    ]);
    expect(rounds.flat().sort()).toEqual(["task-0", "task-2", "task-3", "task-4"]);
    expect(await getQueuePosition(db, "task-1")).toMatchObject({ ownerCap: null });
    const line = "Waiting for a project slot. Running limit 1.";
    const [wait] = await db.run((q) => listWaitsSteps(q, ["task-1"]));
    const deadline = 2 + 24 * 60 * 60_000;
    expect(wait).toMatchObject({ reason: "project_limit", line, deadlineAt: deadline });
    const phases = await db.run((q) =>
      currentPhasesForItemsSteps(q, ["task-1"], NOW + 1, {
        kind: "dashboard",
        workspaceId,
        runnerNames: "all",
        issues: "all",
        accessDetail: true,
      }),
    );
    expect(phases.get("task-1")?.currentPhase?.text).toBe(line);
    const item = (await getWorkItem(db, "task-1"))!;
    const question = () => db.run((q) => openQuestionRowSteps(q, item.sessionId));
    await sweepLiveness(db, deadline - 1);
    expect(await question()).toBeNull();
    await sweepLiveness(db, deadline);
    expect((await question())?.body).toContain(line);
  } finally {
    await close();
  }
});
