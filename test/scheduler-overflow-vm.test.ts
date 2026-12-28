import { expect, test } from "bun:test";
import { setJournalSink, syncSteps } from "../src/db";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("an overflow decision journals its slot terms once a minute", async () => {
  const { db, close } = await tempStore();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const { pair, queue } = await workspaceWithRunners(db);
    const owner = await pair("owner", 1, null);
    const item = `a-${crypto.randomUUID()}`;
    await queue(item);
    const pass = (now: number) =>
      dispatch(db, {
        now,
        admission: workspaceAdmission(db),
        itemRunners: () =>
          syncSteps(() => ({
            repository: "pmdroid/paws-app",
            agent: "claude",
            agentLabel: "Claude",
            runners: [
              {
                id: owner,
                name: "owner",
                rejection: "no free capacity",
                code: "no_free_capacity",
                hostConfig: null,
              },
            ],
          })),
        issueVm: () => syncSteps(() => ({ wait: "Waiting for its issue VM" })),
      });
    const overflows = () => lines.filter((line) => line.startsWith("scheduler overflow"));
    await pass(NOW);
    expect(overflows()).toEqual([
      `scheduler overflow item=${item} runner=owner capacity=1 work=0 helpers=0 reservations=0 open=1 free=1 availability=full`,
    ]);
    await pass(NOW + 30_000);
    expect(overflows()).toHaveLength(1);
    await pass(NOW + 61_000);
    expect(overflows()).toHaveLength(2);
  } finally {
    restore();
    await close();
  }
});
