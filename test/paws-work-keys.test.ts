import { afterEach, expect, test } from "bun:test";
import { WORK_KEY_FORMAT, closesIssue, pullRequestTitleFor } from "../src/core";
import {
  getWorkItemSteps,
  insertIntakeItemSteps,
  mintPawsKeySteps,
  nativeWorkItemKeySteps,
  type Db,
} from "../src/db";
import { publishedPullRequestBody } from "../src/github";
import { itemPathId, worktreeBranch } from "../src/loop";
import { dashboardIssuePath } from "../src/dashboard-links";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  return db;
}

async function insertNative(db: Db, id: string): Promise<void> {
  await db.transaction(function* (q) {
    const columns = yield* nativeWorkItemKeySteps(q);
    yield* q.exec(
      q.orm.insert(q.t.workItem).values({
        id,
        delegationId: `native-${id}`,
        title: "Sort widgets by colour",
        state: "queued",
        position: 0,
        createdAt: 1,
        ...columns,
      }),
    );
  });
}

test("a native work item gets a Paws key, a branch and a pull request with no closing line", async () => {
  const db = await openStore();
  await insertNative(db, "native-1");
  const item = (await db.run((q) => getWorkItemSteps(q, "native-1")))!;
  expect(item.pawsKey).toBe("PAWS-1");
  expect(item.key).toBe("PAWS-1");
  expect(item.issue).toBeNull();
  expect(WORK_KEY_FORMAT.test(item.key)).toBe(true);
  expect(item.branchName).toBe("paws/paws-1");
  expect(itemPathId(item)).toBe("PAWS-1");
  expect(worktreeBranch(item)).toBe("paws/paws-1");
  expect(dashboardIssuePath(item.key)).toBe("/dashboard/issues/PAWS-1");

  expect(closesIssue(item)).toBe(false);
  const body = publishedPullRequestBody({
    issue: item.key,
    closes: closesIssue(item),
    description: "Sorts widgets.",
    evidence: "Closeout: accepted",
  });
  expect(body).toBe("Sorts widgets.\n\nCloseout: accepted\n");
  expect(body).not.toContain("Fixes");
  expect(pullRequestTitleFor(item, "Sort widgets by colour")).toBe(
    "Sort widgets by colour (PAWS-1)",
  );
});

test("a Linear work item keeps its identifier as its key, branch and closing line", async () => {
  const db = await openStore();
  await db.transaction((q) =>
    insertIntakeItemSteps(q, {
      id: "linear-1",
      delegationId: "delegation-1",
      linearIssueId: "issue-uuid-1",
      linearIdentifier: "PAS-123",
      title: "Fix the widget",
      branchName: "paws/pas-123",
      position: 0,
      createdAt: 1,
      brief: undefined,
      taskKey: "initial:session-1",
      sessionKey: "session-1",
    }),
  );
  const item = (await db.run((q) => getWorkItemSteps(q, "linear-1")))!;
  expect(item.pawsKey).toBeNull();
  expect(item.key).toBe("PAS-123");
  expect(item.branchName).toBe("paws/pas-123");
  expect(worktreeBranch(item)).toBe("paws/pas-123");
  expect(closesIssue(item)).toBe(true);
  expect(pullRequestTitleFor(item, "Fix the widget")).toBe("Fix the widget");
  expect(publishedPullRequestBody({ issue: item.key, evidence: "Closeout: accepted" })).toBe(
    "Fixes PAS-123\n\nCloseout: accepted\n",
  );
});

test("native work items started at the same moment get different keys", async () => {
  const db = await openStore();
  const ids = Array.from({ length: 12 }, (_, index) => `native-${index}`);
  await Promise.all(ids.map((id) => insertNative(db, id)));
  const keys = await db.run(function* (q) {
    const found: string[] = [];
    for (const id of ids) found.push((yield* getWorkItemSteps(q, id))!.key);
    return found;
  });
  expect(new Set(keys).size).toBe(ids.length);
  expect([...keys].sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))).toEqual(
    ids.map((_, index) => `PAWS-${index + 1}`),
  );
});

test("a Paws key never takes a prefix that a source key already uses", async () => {
  const db = await openStore();
  // A Linear team keyed PAWS, and a source whose keys start with PAWS_2.
  await seed(db, (q) =>
    q.orm.insert(q.t.workItem).values([
      {
        id: "linear-paws",
        delegationId: "delegation-paws",
        linearIssueId: "issue-paws-1",
        linearIdentifier: "PAWS-1",
        issueProvider: "linear",
        issueExternalId: "issue-paws-1",
        issueKey: "PAWS-1",
        title: "Linear work",
        state: "running",
        position: 0,
        branchName: "paws/paws-1",
        createdAt: 1,
      },
      {
        id: "fixture-paws",
        delegationId: "delegation-fixture",
        issueProvider: "fixture",
        issueExternalId: "fixture-1",
        issueKey: "PAWS_2-1",
        title: "Fixture work",
        state: "completed",
        position: 0,
        branchName: "paws/paws_2-1",
        createdAt: 1,
      },
    ]),
  );
  const minted = await db.transaction(function* (q) {
    const keys: string[] = [];
    for (let n = 0; n < 3; n += 1) keys.push(yield* mintPawsKeySteps(q));
    return keys;
  });
  expect(minted).toEqual(["PAWS_3-1", "PAWS_3-2", "PAWS_3-3"]);
  for (const key of minted) {
    expect(key.startsWith("PAWS-")).toBe(false);
    expect(key.startsWith("PAWS_2-")).toBe(false);
  }

  // `_` in a prefix is literal: PAWSX2-1 does not take the prefix PAWS_2.
  const other = await openStore();
  await seed(other, (q) =>
    q.orm.insert(q.t.workItem).values(
      ["PAWS-9", "PAWSX2-1"].map((key, index) => ({
        id: `source-${index}`,
        delegationId: `delegation-source-${index}`,
        issueProvider: "fixture",
        issueExternalId: `fixture-${index}`,
        issueKey: key,
        title: "Source work",
        state: "running",
        position: 0,
        branchName: `paws/${key.toLowerCase()}`,
        createdAt: 1,
      })),
    ),
  );
  expect(await other.transaction((q) => mintPawsKeySteps(q))).toBe("PAWS_2-1");
});
