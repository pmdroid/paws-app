import { expect, test } from "bun:test";
import {
  getReviewFindingIssueSteps,
  reviewFindingIssuesSteps,
  saveReviewFindingIssueSteps,
  type Db,
  type ReviewFindingIssue,
} from "../src/db";
import { describePglite, withoutForeignKeys } from "./pglite-fixtures";

const finding = { repository: "o/r", location: "src/a.ts:3", text: "a bug" };

function issue(key: string, identifier = "PAS-1"): ReviewFindingIssue {
  return {
    key,
    repository: "o/r",
    path: "src/a.ts",
    lines: "3",
    sourceKind: "linear",
    sourceRef: `id-${identifier}`,
    identifier,
    url: null,
    itemId: null,
    filedBy: "someone",
    filedAt: 10,
  };
}

describePglite((open) => {
  async function withDb(body: (db: Db) => Promise<void>) {
    const opened = await open();
    try {
      await withoutForeignKeys(opened.db);
      await body(opened.db);
    } finally {
      await opened.close();
    }
  }

  const keyA = "a".repeat(64);
  const keyB = "b".repeat(64);

  test("the first filed issue for a key stays and is what save returns", () =>
    withDb(async (db) => {
      expect(await db.run((q) => getReviewFindingIssueSteps(q, keyA))).toBeNull();
      expect(await db.run((q) => saveReviewFindingIssueSteps(q, issue(keyA, "PAS-1")))).toEqual(
        issue(keyA, "PAS-1"),
      );
      expect(await db.run((q) => saveReviewFindingIssueSteps(q, issue(keyA, "PAS-2")))).toEqual(
        issue(keyA, "PAS-1"),
      );
      expect(await db.run((q) => getReviewFindingIssueSteps(q, keyA))).toEqual(
        issue(keyA, "PAS-1"),
      );
    }));

  test("filed issues come back by key, across chunks and repeated keys", () =>
    withDb(async (db) => {
      await db.run((q) => saveReviewFindingIssueSteps(q, issue(keyA)));
      await db.run((q) => saveReviewFindingIssueSteps(q, issue(keyB, "PAS-2")));
      const padding = Array.from({ length: 600 }, (_, n) => String(n).padStart(64, "0"));
      const found = await db.run((q) =>
        reviewFindingIssuesSteps(q, [...padding, keyA, keyA, keyB]),
      );
      expect([...found.keys()].sort()).toEqual([keyA, keyB]);
      expect(found.get(keyB)?.identifier).toBe("PAS-2");
      expect((await db.run((q) => reviewFindingIssuesSteps(q, []))).size).toBe(0);
    }));
});
