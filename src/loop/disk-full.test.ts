import { expect, test } from "bun:test";
import { recordSessionActivitySteps } from "../db";
import { HOST_DISK_FULL_THOUGHT, hostDiskFullThoughtKeySteps } from "./disk-full";
import { tempStore } from "../../test/pglite";

const HOUR = 60 * 60_000;

test("an item gets at most one disk-full thought per hour", async () => {
  const { db, close } = await tempStore();
  try {
    const post = async (itemId: string, now: number) => {
      const key = await db.run((q) => hostDiskFullThoughtKeySteps(q, itemId, now));
      if (key !== null && typeof key !== "string")
        await db.run((q) =>
          recordSessionActivitySteps(q, {
            sessionId: `ses-${itemId}`,
            itemId,
            kind: "thought",
            body: HOST_DISK_FULL_THOUGHT,
            sourceKey: `post:${key.key}`,
            series: key.series,
            now,
          }),
        );
      return key !== null;
    };
    const start = 10 * HOUR;
    expect(await post("item-a", start)).toBe(true);
    expect(await post("item-a", start + 1)).toBe(false);
    expect(await post("item-a", start + HOUR - 1)).toBe(false);
    expect(await post("item-b", start + 1)).toBe(true);
    expect(await post("item-a", start + HOUR)).toBe(true);
    expect(await post("item-a", start + HOUR + 1)).toBe(false);
  } finally {
    await close();
  }
});
