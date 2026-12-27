import { afterEach, expect, test } from "bun:test";
import { listRunnerAgentsSteps, postgresDb, recordRunnerAgentsSteps } from "../src/db";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";
import { insertRunnerSteps } from "./runner-dialect-seed";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

describePglite((connect) => {
  test("a runner lists the version of each coding agent that it runs now", async () => {
    const handle = await connect();
    open.push(handle);
    const db = postgresDb(handle.db.orm, () => new Map([["sample-agent", "Sample agent"]]));
    const record = (rows: Parameters<typeof recordRunnerAgentsSteps>[2], at: number) =>
      db.run((q) => recordRunnerAgentsSteps(q, "box", rows, at));
    const list = () => db.run((q) => listRunnerAgentsSteps(q, "box"));
    await db.run((q) => insertRunnerSteps(q, "box"));
    expect(await list()).toEqual([]);

    await record(
      [
        { agent: "codex", version: "0.9.0", status: "current" },
        { agent: "claude", version: "1.0.0", status: "current" },
        { agent: "claude", version: "1.1.0", status: "failed", target: "t1", error: "disk full" },
        { agent: "sample-agent", version: "2.0.0", status: "current" },
      ],
      100,
    );
    expect(await list()).toEqual([
      { agent: "claude", current: "1.0.0", reportedAt: 100 },
      { agent: "codex", current: "0.9.0", reportedAt: 100 },
    ]);

    await record([{ agent: "claude", version: "1.1.0", status: "current" }], 200);
    expect(await list()).toEqual([{ agent: "claude", current: "1.1.0", reportedAt: 200 }]);
  });
});
