import { expect, test } from "bun:test";
import { FakeClock } from "../src/core";
import { JobLoop, listJobs, OutboxDispatcher, saveItemDependenciesSteps } from "../src/db";
import { Orchestrator } from "../src/loop";
import { startWorkFromIssue } from "../src/work-start";
import { confirmFakeMergePg, workspaceAdmission } from "./fake-workspace";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";

test("work with no Linear session starts with the results of what blocked it", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  const start = async (key: string) => {
    await startWorkFromIssue(db, {
      instance: "linear",
      eventKey: key,
      issue: { provider: "linear", externalId: key, key },
      brief: { key, title: key, description: null },
      owner: { workspaceId: "ws", userId: "ada" },
    });
    return (
      await sqlRows<{ id: string }>(db, `SELECT id FROM work_item WHERE issue_key = '${key}'`)
    )[0]!.id;
  };
  const land = async (id: string, result: string) => {
    await confirmFakeMergePg(db, id);
    await sqlRun(
      db,
      `INSERT INTO run (id, item_id, kind, agent, status, checkpoint, created_at, updated_at)
       VALUES ('run-${id}', '${id}', 'implement', 'codex', 'ended', '{"resultBody":"${result}"}', 0, 0)`,
    );
    await sqlRun(
      db,
      `UPDATE work_item SET state = 'merged', current_run_id = 'run-${id}' WHERE id = '${id}'`,
    );
  };
  try {
    for (const statement of [
      "INSERT INTO workspace_user (id, linear_user_id, name, email) VALUES ('ada', 'ada', 'Ada', 'a@b.c')",
      "INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('ws', 'org', 'WS', 1)",
      "INSERT INTO workspace_member (workspace_id, user_id, role, source, active, checked_at) VALUES ('ws', 'ada', 'member', 'linear', 1, 1)",
    ])
      await sqlRun(db, statement);
    const [table, api, last] = [await start("table"), await start("api"), await start("last")];
    await db.transaction((q) =>
      saveItemDependenciesSteps(q, last, [
        { kind: "item", ref: table },
        { kind: "linear", ref: "api" },
      ]),
    );
    expect(await orchestrator.dependencyHandoff(last)).toBeUndefined();
    await land(table, "Added the table.");
    await land(api, " ");
    await orchestrator.reconcileExecution();
    expect((await listJobs(db)).map(({ payload }) => payload)).toContainEqual({
      itemId: last,
      handoff: "Completed dependencies:\ntable: Added the table.\n\napi: Completed.",
    });
  } finally {
    await close();
  }
});
