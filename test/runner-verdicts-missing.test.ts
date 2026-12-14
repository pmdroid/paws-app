import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getQueuePosition,
  listItemHolds,
  runnerVerdictsMissingLine,
  syncSteps,
  type Db,
  type RunnerVerdictsMissing,
} from "../src/db";
import { queueWaitingFor } from "../src/loop/queue-waiting-for";
import { itemRunnerVerdictsOutcomeSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function database(): Promise<Db> {
  const { db, close } = await tempStore();
  closeStores.push(close);
  return db;
}

const SOURCES: [RunnerVerdictsMissing, string][] = [
  [{ missing: "settings_unavailable" }, "Paws couldn’t load runner settings."],
  [{ missing: "admission_pending", read: "repository" }, "Waiting for repository settings"],
  [{ missing: "admission_pending", read: "labels" }, "Waiting for issue labels"],
  [{ missing: "profile_missing" }, "The item has no implementer profile"],
  [{ missing: "vm_intake" }, "Waiting for issue VM admission"],
  [
    { missing: "vm_disabled_no_runner" },
    "No eligible runner. Issue VMs are off. Pair a runner or ask an admin to enable them.",
  ],
  [{ missing: "session_missing" }, "Waiting for the issue’s Linear session."],
  [{ missing: "issue_missing" }, "The session has no linked issue."],
  [{ missing: "workspace_missing" }, "This issue has no linked workspace."],
  [{ missing: "team_missing" }, "The issue’s team isn’t linked to the workspace."],
  [{ missing: "owner_missing" }, "The issue owner isn’t linked to a workspace member."],
  [{ missing: "access_pending", access: "repository" }, "Waiting for repository access"],
  [{ missing: "access_pending", access: "workspace" }, "Waiting for workspace access"],
  [{ missing: "access_pending", access: "repository", denied: true }, "Repository access required"],
  [
    { missing: "access_pending", access: "workspace", denied: true },
    "Active workspace membership required",
  ],
  [{ missing: "authority_changed" }, "Rechecking who can run this issue"],
  [{ missing: "unreported" }, "Runner eligibility has not been reported for this item"],
];

test("each missing-verdict source gives the same text in the hold and the queue position", async () => {
  const db = await database();
  const { pair, queue } = await workspaceWithRunners(db);
  await pair("agentbox", 1, [REPOSITORY]);
  await queue("waiting");
  for (const [missing, text] of SOURCES) {
    expect(
      await dispatch(db, {
        now: NOW,
        admission: workspaceAdmission(db),
        itemRunners: () => syncSteps(() => missing),
        waitingFor: queueWaitingFor,
      }),
    ).toEqual([]);
    const hold = (await listItemHolds(db)).find((row) => row.itemId === "waiting");
    const position = await getQueuePosition(db, "waiting");
    expect(hold?.blockers).toEqual([text]);
    expect(position?.waitingFor).toEqual({ kind: "runner", text });
    expect(JSON.stringify([hold, position])).not.toContain("placement scope");
  }
});

test("a plain null verdict reads as unreported, and a discarded one names no reason", async () => {
  expect(queueWaitingFor(null, false, "slots")).toEqual({
    kind: "runner",
    text: "Runner eligibility has not been reported for this item",
  });
  expect(runnerVerdictsMissingLine({ missing: "discard" })).toBeNull();
  expect(queueWaitingFor({ missing: "discard" }, false, "slots")).toEqual({
    kind: "slots",
    text: "slots",
  });
});

test("placement names the missing link instead of returning null", async () => {
  const db = await database();
  const { pair, queue } = await workspaceWithRunners(db);
  await pair("agentbox", 1, [REPOSITORY]);
  const outcome = (itemId: string) =>
    db.run((q) => itemRunnerVerdictsOutcomeSteps(q, db, { itemId, agent: "claude", now: NOW }));

  await queue("ready");
  expect("runners" in (await outcome("ready"))).toBe(true);

  await queue("no-session");
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ sessionKey: "session-gone" })
      .where(eq(q.t.workItem.id, "no-session")),
  );
  expect(await outcome("no-session")).toEqual({ missing: "session_missing" });

  await queue("no-owner");
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: null, delegatedBy: "stranger" })
        .where(eq(q.t.workItem.id, "no-owner")),
    (q) =>
      q.orm
        .update(q.t.linearSession)
        .set({ creatorId: "stranger" })
        .where(eq(q.t.linearSession.sessionId, "session-no-owner")),
  );
  expect(await outcome("no-owner")).toEqual({ missing: "owner_missing" });

  expect(await outcome("absent")).toEqual({ missing: "discard" });
});

test("placement names the failed access check and an explicit denial", async () => {
  const db = await database();
  const { pair, queue, userId } = await workspaceWithRunners(db);
  await pair("agentbox", 1, [REPOSITORY]);
  const outcome = (itemId: string) =>
    db.run((q) => itemRunnerVerdictsOutcomeSteps(q, db, { itemId, agent: "claude", now: NOW }));

  await queue("outside");
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItemRepository)
      .set({ repo: "elsewhere" })
      .where(eq(q.t.workItemRepository.itemId, "outside")),
  );
  const outside = await outcome("outside");
  expect(outside).toEqual({ missing: "access_pending", access: "repository" });
  expect(runnerVerdictsMissingLine(outside as RunnerVerdictsMissing)).toBe(
    "Waiting for repository access",
  );

  await queue("revoked");
  await seed(db, (q) =>
    q.orm
      .update(q.t.workspaceMember)
      .set({ revokedAt: NOW })
      .where(eq(q.t.workspaceMember.userId, userId)),
  );
  const revoked = await outcome("revoked");
  expect(revoked).toEqual({ missing: "access_pending", access: "workspace", denied: true });
  expect(runnerVerdictsMissingLine(revoked as RunnerVerdictsMissing)).toBe(
    "Active workspace membership required",
  );
});
