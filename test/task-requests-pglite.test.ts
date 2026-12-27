import { afterEach, expect, test } from "bun:test";
import { getTaskClassificationSteps, saveTaskClassificationSteps } from "../src/db";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

describePglite((connect) => {
  test("a classification is saved once and read back parsed", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    expect(await db.run((q) => getTaskClassificationSteps(q, "task"))).toBeNull();
    await db.run((q) =>
      saveTaskClassificationSteps(q, "task", { mode: "clarify", question: "Which repo?" }),
    );
    await db.run((q) => saveTaskClassificationSteps(q, "task", { mode: "answer" }));
    expect(await db.run((q) => getTaskClassificationSteps(q, "task"))).toEqual({
      mode: "clarify",
      question: "Which repo?",
    });
  });
});
