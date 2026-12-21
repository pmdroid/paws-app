import { expect, test } from "bun:test";
import { linkedBranch, taskBranchKey, worktreeBranch, worktreeStartRef } from "./sources";

const item = {
  id: "01ITEM",
  taskKey: "initial:ACME-7",
  key: "ACME-7",
  continuesBranch: null,
};

test("an item without a linked pull request keeps its own branch from main", () => {
  expect(worktreeBranch(item)).toBe("paws/acme-7");
  expect(worktreeStartRef(item)).toBeUndefined();
  expect(linkedBranch(item)).toEqual({});
});

test("a linked pull request gives the item its head branch and starting commit", () => {
  const linked = {
    ...item,
    linkedPull: { number: 4, headBranch: "feature/shelves", headSha: "c".repeat(40) },
  };
  expect(worktreeBranch(linked)).toBe("feature/shelves");
  expect(worktreeStartRef(linked)).toBe("c".repeat(40));
  expect(linkedBranch(linked)).toEqual({ branch: "feature/shelves" });
  expect(taskBranchKey(linked)).toBe("acme-7");
});

test("an item with no outside issue names its branch after its own id", () => {
  const native = { id: "01NATIVE", taskKey: null, key: "01NATIVE", continuesBranch: null };
  expect(worktreeBranch(native)).toBe("paws/01native");
});
