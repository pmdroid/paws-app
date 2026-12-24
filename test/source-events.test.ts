import { afterEach, expect, test } from "bun:test";
import {
  connectionChangeResetsAccess,
  type IssueClosedEvent,
  type LinearCommand,
} from "../src/core";
import { getWorkItemSteps, listOutbox, type Db } from "../src/db";
import {
  linearConnectionChangedEvent,
  linearIssueClosedEvent,
  type LinearAdministration,
} from "../src/linear";
import { closeClosedIssueTasks, issueClosedResponse } from "../src/loop";
import { saveAndStartWork, type SaveWorkInput, type StartActor } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "ada",
        role: "admin",
        source: "linear",
        active: 1,
        checkedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
  );
  return db;
}

function request(overrides: Partial<SaveWorkInput>): SaveWorkInput {
  return {
    actor: ADA,
    title: "Sort widgets by colour",
    brief: "Add a colour sort to the widget list.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: "key-1",
    now: 10,
    ...overrides,
  };
}

async function started(db: Db, overrides: Partial<SaveWorkInput>): Promise<string> {
  const result = await saveAndStartWork(db, request(overrides));
  if (!result.ok) throw new Error(result.refusal.message);
  return result.item.id;
}

const githubIssueClosed = (outcome: IssueClosedEvent["outcome"], closedAtMs = 100) =>
  ({
    kind: "issue_closed",
    issue: {
      source: "github",
      sourceName: "GitHub",
      externalId: "acme/widgets#7",
      key: "widgets#7",
      organizationId: null,
    },
    outcome,
    closedAtMs,
  }) satisfies IssueClosedEvent;

test("an issue closed in another source cancels the work started for it, and only that work", async () => {
  const db = await openStore();
  const fromIssue = await started(db, {
    source: { provider: "github", externalId: "acme/widgets#7", key: "widgets#7" },
  });
  const native = await started(db, { idempotencyKey: "key-2", title: "No issue" });
  const commands: LinearCommand[] = [];

  const outcomes = await closeClosedIssueTasks(db, githubIssueClosed("cancelled"), {
    notify: (command) => commands.push(command),
    now: () => 200,
  });

  expect(outcomes).toEqual([{ itemId: fromIssue, outcome: "cancelled" }]);
  expect(commands.map((command) => command.itemId)).toEqual([fromIssue]);
  expect((await db.run((q) => getWorkItemSteps(q, fromIssue)))?.state).toBe("cancelled");
  expect((await db.run((q) => getWorkItemSteps(q, native)))?.state).not.toBe("cancelled");
});

test("an issue taken back from Paws stops its work and leaves its pull request open", async () => {
  const db = await openStore();
  const item = await started(db, {
    source: { provider: "github", externalId: "acme/widgets#7", key: "widgets#7" },
  });
  await closeClosedIssueTasks(db, githubIssueClosed("withdrawn"), {
    notify: () => {},
    now: () => 200,
  });
  expect((await db.run((q) => getWorkItemSteps(q, item)))?.state).toBe("cancelled");
  const queued = JSON.stringify(await listOutbox(db));
  expect(queued).not.toContain("canceled in");
  expect(issueClosedResponse("withdrawn", "GitHub")).toBe(
    "Stopped: Paws was removed from the issue in GitHub.",
  );
});

test("work started after the issue closed in its source stays", async () => {
  const db = await openStore();
  const item = await started(db, {
    source: { provider: "github", externalId: "acme/widgets#7", key: "widgets#7" },
    now: 500,
  });

  expect(
    await closeClosedIssueTasks(db, githubIssueClosed("completed", 100), { notify: () => {} }),
  ).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, item)))?.state).not.toBe("cancelled");
});

test("the same issue id from another source closes nothing", async () => {
  const db = await openStore();
  await started(db, {
    source: { provider: "jira", externalId: "acme/widgets#7", key: "WID-7" },
  });

  expect(
    await closeClosedIssueTasks(db, githubIssueClosed("completed"), { notify: () => {} }),
  ).toEqual([]);
});

test("the closed response names the source the issue was canceled in", () => {
  expect(issueClosedResponse("completed", "GitHub")).toBe(
    "Closed: the issue was completed outside this task.",
  );
  expect(issueClosedResponse("cancelled", "Linear")).toBe(
    "Closed: the issue was canceled in Linear.",
  );
});

test("a Linear closed issue maps to the core event, with a duplicate already read as canceled", () => {
  expect(
    linearIssueClosedEvent({
      issueId: "issue-1",
      organizationId: "org",
      identifier: "ENG-1",
      stateType: "canceled",
      closedAtMs: 7,
    }),
  ).toEqual({
    kind: "issue_closed",
    issue: {
      source: "linear",
      sourceName: "Linear",
      externalId: "issue-1",
      key: "ENG-1",
      organizationId: "org",
    },
    outcome: "cancelled",
    closedAtMs: 7,
  });
});

test("a revoked app or changed teams reset access, and a notification does not", () => {
  const installation = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  const changes: LinearAdministration[] = [
    { ...installation, kind: "revoked", createdAtMs: 1 },
    {
      ...installation,
      kind: "teams",
      createdAtMs: 1,
      canAccessAllPublicTeams: false,
      addedTeamIds: [],
      removedTeamIds: ["team"],
    },
    {
      ...installation,
      kind: "notification",
      createdAtMs: 1,
      notificationId: "n",
      action: "issueNewComment",
      issueId: "issue",
      teamId: "team",
      actorId: null,
    },
  ];
  const events = changes.map(linearConnectionChangedEvent);

  expect(events.map((event) => event.change)).toEqual([
    "revoked",
    "access_changed",
    "notification",
  ]);
  expect(events.map(connectionChangeResetsAccess)).toEqual([true, true, false]);
});
