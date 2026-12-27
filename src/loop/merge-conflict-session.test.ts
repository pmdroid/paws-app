import { expect, test } from "bun:test";
import { getWorkItem } from "../db";
import { postMergeConflictSteps } from "../merge";
import { tempStore } from "../../test/pglite";
import { insertSavedWork } from "../../test/saved-work-item";
import { postedTexts } from "../../test/start-work";

test("a conflict after the pull request opened is noted on the session once per head", async () => {
  const { db, close } = await tempStore();
  try {
    const { sessionId } = await insertSavedWork(db, {
      id: "ACME-7",
      now: 1_000,
      set: { state: "merge_queue" },
    });
    const announce = async (head: string) => {
      const item = (await getWorkItem(db, "ACME-7"))!;
      return db.transaction((q) =>
        postMergeConflictSteps(q, item, { sessionId, pullNumber: 988, head }, 1_000),
      );
    };
    const note = {
      itemId: "ACME-7",
      kind: "thought",
      body: "Main moved and #988 now conflicts with it. Rebasing onto main.",
    };

    await announce("1bf8429");
    await announce("1bf8429");
    expect(await postedTexts(db)).toEqual([note]);

    await announce("2bf8429");
    expect(await postedTexts(db)).toEqual([note, note]);
  } finally {
    await close();
  }
});
