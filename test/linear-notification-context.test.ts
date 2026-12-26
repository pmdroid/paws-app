import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  advanceLinearSessionGeneration,
  bindLinearSessionTask,
  getLinearSessionContext,
  openPawsStore,
  recordLinearInstallation,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { refreshLinearNotificationContext } from "../src/loop";
import { intakeDelegatedIssue } from "../src/intake";
import { tempHome } from "./helpers";
import { copyMigratedPglite } from "./pglite";

const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

test("child notifications refresh only their installation sessions and retain context after restart", async () => {
  const pgliteDir = join(tempHome(), "pglite");
  await copyMigratedPglite(pgliteDir);
  const open = await openPawsStore({ url: null, pgliteDir });
  const db = open.store;
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Parent",
      description: null,
      subIssues: [{ linearIssueId: "child", identifier: "ENG-2", title: "Child" }],
    },
  ]);
  const task = await intakeDelegatedIssue(db, tracker, { linearIssueId: "parent" });
  if (!task.ok) throw new Error("Unexpected intake cycle");
  await recordLinearInstallation(db, {
    ...scope,
    sessionId: "session",
    teamId: "team",
    observedAtMs: 1,
  });
  await bindLinearSessionTask(db, "session", task.delegation.id);
  tracker.issueContexts.set("child", {
    id: "child",
    teamId: "team",
    issue: { state: { type: "started" }, reactions: [{ emoji: "thumbsup" }] },
    comments: [{ id: "comment", body: "Child clarification" }],
  });
  const notification = {
    ...scope,
    kind: "notification" as const,
    issueId: "child",
    teamId: "team",
    action: "issueNewComment",
    actorId: "human",
    notificationId: "notice",
    createdAtMs: 10,
  };
  await refreshLinearNotificationContext(db, tracker, {
    ...notification,
    organizationId: "other",
  });
  expect(await getLinearSessionContext(db, "session")).toBe("");
  await refreshLinearNotificationContext(db, tracker, notification);
  expect(await getLinearSessionContext(db, "session")).toContain("Child clarification");
  expect(await getLinearSessionContext(db, "session")).toContain("thumbsup");
  tracker.issueContexts.set("child", {
    id: "child",
    teamId: "team",
    issue: {},
    comments: [{ body: "Stale event" }],
  });
  await refreshLinearNotificationContext(db, tracker, {
    ...notification,
    createdAtMs: 9,
  });
  expect(await getLinearSessionContext(db, "session")).not.toContain("Stale event");
  const original = await getLinearSessionContext(db, "session");
  const pending = Promise.withResolvers<ReturnType<typeof tracker.issueContexts.get>>();
  const reading = Promise.withResolvers<void>();
  tracker.getIssueContext = async () => {
    reading.resolve();
    return (await pending.promise)!;
  };
  const refresh = refreshLinearNotificationContext(db, tracker, {
    ...notification,
    createdAtMs: 11,
  });
  await reading.promise;
  await advanceLinearSessionGeneration(db, "session");
  pending.resolve({
    id: "child",
    teamId: "team",
    issue: {},
    comments: [{ body: "Obsolete generation" }],
  });
  await refresh;
  expect(await getLinearSessionContext(db, "session")).toBe(original);
  await open.close();
  const reopened = await openPawsStore({ url: null, pgliteDir });
  expect(await getLinearSessionContext(reopened.store, "session")).toBe(original);
  await reopened.close();
});
