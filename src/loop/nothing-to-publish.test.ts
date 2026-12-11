import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getWorkItem } from "../db";
import {
  completeWithoutPullSteps,
  completesWithoutPull,
  keepsPull,
  saysNoChangeNeeded,
} from "./nothing-to-publish";
import { insertWorkItem, seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

test("a final message that says no change is needed is told apart from other endings", () => {
  expect(saysNoChangeNeeded("This task needs no code change … PR #18 is still open.")).toBe(true);
  expect(saysNoChangeNeeded("No changes are needed; main already counts widgets.")).toBe(true);
  expect(saysNoChangeNeeded("Widgets are already counted per shelf; nothing to change.")).toBe(
    true,
  );
  expect(saysNoChangeNeeded("Rebased onto main and fixed the failing check.")).toBe(false);
  expect(saysNoChangeNeeded("")).toBe(false);
});

test("the open pull request answers complete or keep", () => {
  expect(completesWithoutPull({ answer: "Close the pull request and complete" })).toBe(true);
  expect(keepsPull({ answer: " keep the pull request and merge " })).toBe(true);
  expect(keepsPull({ answer: "Close the pull request and complete" })).toBe(false);
});

test("an empty branch completes from verifying unless a Stop was requested", async () => {
  const store = await tempStore();
  try {
    for (const [id, cancelRequested] of [
      ["ACME-1", 0],
      ["ACME-2", 1],
    ] as const) {
      await insertWorkItem(store.db, id);
      await seed(store.db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ state: "verifying", cancelRequested })
          .where(eq(q.t.workItem.id, id)),
      );
    }
    const complete = (id: string) =>
      store.db.transaction((q) => completeWithoutPullSteps(q, id, 1, "verifying"));
    expect(await complete("ACME-1")).toBe(true);
    expect(await complete("ACME-2")).toBe(false);
    expect((await getWorkItem(store.db, "ACME-1"))?.state).toBe("completed");
    expect((await getWorkItem(store.db, "ACME-2"))?.state).toBe("verifying");
  } finally {
    await store.close();
  }
});
