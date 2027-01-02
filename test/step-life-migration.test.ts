import { afterEach, expect, test } from "bun:test";
import type { WorkflowStepState, WorkItemState } from "../src/core";
import { SHIPPED_FLOW } from "../src/issue-flows";
import { beforeMigration } from "./before-migration";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const text = (value: unknown) =>
  value === null
    ? "NULL"
    : `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;

type Four = readonly [WorkflowStepState, WorkflowStepState, WorkflowStepState, WorkflowStepState];
const NAMES = ["implement", "closeout", "pr", "merge"] as const;
const IMPLEMENT: Four = ["running", "open", "open", "open"];
const CLOSEOUT: Four = ["done", "running", "open", "open"];
const MERGE: Four = ["done", "done", "done", "running"];

async function before() {
  const db = await beforeMigration("step_life");
  closers.push(db.close);
  const insert = (table: string, row: Record<string, unknown>) =>
    db.exec(
      `INSERT INTO "${table}" (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(text).join(", ")})`,
    );
  await insert("workspace", { id: "w", linear_organization_id: "org", name: "A", created_at: 1 });
  return {
    ...db,
    async work(id: string, state: WorkItemState, steps: Four | null, merged: string | null = null) {
      await insert("work_item", {
        ...{ id, delegation_id: id, session_id: id, title: id, state },
        ...{ branch_name: `paws/${id}`, position: 0, created_at: 1 },
      });
      await insert("work_start", {
        ...{ item_id: id, workspace_id: "w", idempotency_key: id, mode: "code" },
        ...{ repository: "acme/widgets", proposed_by: "bo", proposed_at: 1 },
        ...{ started_by: steps ? "bo" : null, started_at: steps ? 2 : null },
      });
      await insert("workflow_run", {
        ...{ id: `run-${id}`, workspace_id: "w", workflow: "paws", subject: id, version: 1 },
        ...{ trigger: "paws/issue", definition: SHIPPED_FLOW, input: {}, content: id, item_id: id },
        ...{ why: "shipped", state: "running", created_at: 1, updated_at: 1 },
      });
      for (const [at, name] of NAMES.entries())
        await insert("workflow_step", {
          ...{ run_id: `run-${id}`, name, state: steps?.[at] ?? "open" },
          execution_id: name === "merge" ? merged : null,
        });
    },
    async execution(
      id: string,
      key: string,
      number: number,
      state: "waiting" | "working" | "away" | "done" | "stopping",
      purpose: "implement" | "check" | null = null,
      kind = purpose ? "runner" : key.split(":")[0]!,
    ) {
      const sent = state !== "waiting" && state !== "working";
      await insert("execution", {
        ...{ id, workspace_id: "w", kind, key, number, input: {}, changes: false, limit_ms: 1 },
        ...{ state, created_at: number, ended_at: state === "done" ? 9 : null },
        ...{ dispatch_id: sent ? id : null, deadline_at: sent ? 9 : null },
      });
      if (purpose)
        await insert("work_execution", {
          ...{ execution_id: id, item_id: key.split(":")[1], purpose, base: "b" },
          ...(purpose === "check" ? { head: "h", policy_digest: "p" } : {}),
        });
    },
    wait: (item: string, state: WorkItemState) =>
      insert("wait_record", {
        ...{ item_id: item, reason: "ci", item_state: state, since: 1, line: "", detail: {} },
        look_at: 1,
      }),
    links: async (item: string) =>
      Object.fromEntries(
        (
          await db.read<{ name: string; execution_id: string | null }>(
            `SELECT name, execution_id FROM workflow_step WHERE run_id = 'run-${item}' AND execution_id IS NOT NULL`,
          )
        ).map((row) => [row.name, row.execution_id]),
      ),
    turns: (item: string) =>
      db.read<{ id: string; number: number; state: string; base: string | null }>(
        `SELECT e.id, e.number, e.state, w.base FROM execution e JOIN work_execution w ON w.execution_id = e.id
         WHERE w.item_id = '${item}' ORDER BY e.number`,
      ),
    waits: async () =>
      Object.fromEntries(
        (
          await db.read<{ item_id: string; step: string | null }>(
            "SELECT item_id, step FROM wait_record",
          )
        ).map((row) => [row.item_id, row.step]),
      ),
  };
}

test("waiting work gets the turn that waits with it", async () => {
  const db = await before();
  await db.work("first", "queued", IMPLEMENT);
  await db.work("again", "queued", IMPLEMENT);
  await db.execution("e1", "turn:again", 1, "done", "implement");
  await db.work("saving", "queued", IMPLEMENT);
  await db.execution("e2", "turn:saving", 1, "stopping", "implement");
  await db.work("out", "queued", IMPLEMENT);
  await db.execution("e3", "turn:out", 1, "away", "implement");
  await db.work("proposed", "proposed", null);
  await db.update();
  for (const [item, number] of [
    ["first", 1],
    ["again", 2],
    ["saving", 2],
  ] as const) {
    const turn = (await db.turns(item)).at(-1)!;
    expect([item, turn]).toEqual([
      item,
      {
        id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
        number,
        state: "waiting",
        base: null,
      },
    ]);
    expect(await db.links(item)).toEqual({ implement: turn.id });
  }
  expect(await db.turns("out")).toEqual([{ id: "e3", number: 1, state: "away", base: "b" }]);
  expect(await db.links("out")).toEqual({ implement: "e3" });
  expect(await db.turns("proposed")).toEqual([]);
  expect(await db.links("proposed")).toEqual({});
});

test("each step that began names its newest execution", async () => {
  const db = await before();
  for (const [item, state] of [
    ["running", "running"],
    ["recovering", "recovering"],
  ] as const) {
    await db.work(item, state, IMPLEMENT);
    await db.execution(`${item}-1`, `turn:${item}`, 1, "done", "implement");
    await db.execution(`${item}-2`, `turn:${item}`, 2, "away", "implement");
  }
  await db.work("verifying", "verifying", CLOSEOUT);
  await db.execution("turn", "turn:verifying", 1, "done", "implement");
  await db.execution("old", "checks:verifying:1", 2, "done", "check");
  await db.execution("new", "checks:verifying:2", 3, "away", "check");
  await db.work("merging", "merge_queue", MERGE);
  await db.execution("pull", "pull-request:merging", 1, "done");
  await db.execution("merge", "merge:merging", 1, "working");
  await db.execution("read", "merged-by", 1, "working", null, "paws/merged");
  await db.work("merged", "merged", MERGE, "read");
  await db.execution("merge2", "merge:merged", 1, "done");
  await db.update();
  expect(await db.links("running")).toEqual({ implement: "running-2" });
  expect(await db.links("recovering")).toEqual({ implement: "recovering-2" });
  expect(await db.links("verifying")).toEqual({ implement: "turn", closeout: "new" });
  expect(await db.links("merging")).toEqual({ pr: "pull", merge: "merge" });
  // Why: That step already reads the commit that was merged.
  expect(await db.links("merged")).toEqual({ merge: "read" });
});

test("an open wait says at which step the work is", async () => {
  const db = await before();
  const cases = [
    ["queued", IMPLEMENT, "implement"],
    ["running", IMPLEMENT, "implement"],
    ["paused", ["done", "asking", "open", "open"], "closeout"],
    ["merge_queue", ["done", "done", "ready", "open"], "pull_request"],
    ["failed", ["done", "done", "done", "failed"], "merge"],
    ["proposed", null, null],
  ] as const;
  for (const [state, steps] of cases) {
    await db.work(state, state, steps);
    await db.wait(state, state);
  }
  await db.update();
  expect(await db.waits()).toEqual(
    Object.fromEntries(cases.map(([state, , step]) => [state, step])),
  );
});
