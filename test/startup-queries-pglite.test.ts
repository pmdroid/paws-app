import { expect, test } from "bun:test";
import { pruneRunnerEventsSteps } from "../src/db";
import { describePglite } from "./pglite-fixtures";

describePglite((open) => {
  test("pruning runner events runs on PGlite", async () => {
    const { db, close } = await open();
    try {
      expect(await db.run((q) => pruneRunnerEventsSteps(q, Date.now(), 10))).toBe(0);
    } finally {
      await close();
    }
  });
});
