import { expect, test } from "bun:test";
import { runnerTestCapacitySteps } from "./index";
import { seed, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { seedRunner } from "../../test/runner-rows";

test("a runner's test capacity leaves the agent turn its share and defaults to 4/8", async () => {
  const { db, close } = await tempStore();
  try {
    await withoutForeignKeys(db);
    const capacity = () => db.run((q) => runnerTestCapacitySteps(q, "r1"));
    await seedRunner(db, "r1");
    expect(await capacity()).toEqual({ cpus: 4, memoryGb: 8 });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerHostStatus).values({
        runnerId: "r1",
        cpuCount: 8,
        memoryTotalBytes: 16.75 * 1024 ** 3,
        reportedAt: 1_000_000,
      }),
    );
    expect(await capacity()).toEqual({ cpus: 6, memoryGb: 12.7 });
  } finally {
    await close();
  }
});
