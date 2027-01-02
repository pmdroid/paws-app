import { afterEach, expect, test } from "bun:test";
import { WORK_ITEM_STATES, type WorkflowStepState, type WorkItemState } from "../src/core";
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

const NAMES = ["implement", "closeout", "pr", "merge"] as const;
type Four = readonly [WorkflowStepState, WorkflowStepState, WorkflowStepState, WorkflowStepState];
type Definition = Readonly<{ steps: Readonly<Record<string, unknown>> }>;

async function before(migration = "work_event_steps") {
  const db = await beforeMigration(migration);
  closers.push(db.close);
  const insert = (table: string, row: Record<string, unknown>) =>
    db.exec(
      `INSERT INTO "${table}" (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(text).join(", ")})`,
    );
  await insert("workspace", {
    id: "w",
    linear_organization_id: "org",
    name: "Acme",
    created_at: 1,
  });
  return {
    ...db,
    /* Why: Work with the events behind it and the steps of its run as the version before left them. */
    async work(
      id: string,
      went: readonly WorkItemState[],
      steps: Four | null,
      {
        definition = SHIPPED_FLOW as Definition,
        others = {} as Record<string, WorkflowStepState>,
      } = {},
    ) {
      const state = went.at(-1)!;
      await insert("work_item", {
        ...{ id, delegation_id: id, session_id: id, title: id, state },
        ...{ branch_name: `paws/${id}`, position: 0, created_at: 1 },
      });
      const began = state !== "proposed" && state !== "planning";
      await insert("work_start", {
        ...{ item_id: id, workspace_id: "w", idempotency_key: id, mode: "code" },
        ...{ repository: "acme/widgets", proposed_by: "bo", proposed_at: 1 },
        ...{ started_by: began ? "bo" : null, started_at: began ? 2 : null },
      });
      for (const [at, to] of went.entries())
        await insert("work_item_event", {
          ...{ item_id: id, version: at + 1, at: at + 1, event: "test" },
          ...{ from_state: went[at - 1] ?? "proposed", to_state: to },
        });
      if (!steps) return;
      await insert("workflow_run", {
        ...{ id: `run-${id}`, workspace_id: "w", workflow: "paws", subject: id, version: 1 },
        ...{ trigger: "paws/issue", definition, input: {}, content: id, item_id: id },
        ...{ why: "shipped", state: "running", created_at: 1, updated_at: 1 },
      });
      for (const [name, one] of [
        ...NAMES.map((n, at) => [n, steps[at]!]),
        ...Object.entries(others),
      ])
        await insert("workflow_step", { run_id: `run-${id}`, name, state: one });
    },
    steps: async (id: string) => {
      const rows = await db.read<{ name: string; state: WorkflowStepState }>(
        `SELECT name, state FROM workflow_step WHERE run_id = 'run-${id}'`,
      );
      return NAMES.map((name) => rows.find((row) => row.name === name)!.state);
    },
    run: async (id: string) => {
      const [row] = await db.read<{ state: string; closed: string | null; ended: boolean }>(
        `SELECT state, closed, ended_at IS NOT NULL AS ended FROM workflow_run WHERE id = 'run-${id}'`,
      );
      return row!;
    },
    events: async (id: string) =>
      (
        await db.read<{ from_step: string | null; to_step: string | null }>(
          `SELECT from_step, to_step FROM work_item_event WHERE item_id = '${id}' ORDER BY id`,
        )
      ).map((row) => [row.from_step, row.to_step]),
  };
}

const IMPLEMENT: Four = ["running", "open", "open", "open"];
const CLOSEOUT: Four = ["done", "running", "open", "open"];
const LANE: Four = ["done", "done", "ready", "open"];
const OPEN = { state: "running", closed: null, ended: false };
const FAILED = { state: "stopped", closed: null, ended: false };
const TO_LANE = ["queued", "running", "verifying", "merge_queue"] as const;

test("the steps of open work catch up with its state", async () => {
  const db = await before();
  const cases: [WorkItemState, readonly WorkItemState[], Four, Four, typeof OPEN][] = [
    ["queued", ["verifying"], CLOSEOUT, IMPLEMENT, OPEN],
    ["running", ["queued"], ["ready", "open", "open", "open"], IMPLEMENT, OPEN],
    ["verifying", ["queued", "running"], IMPLEMENT, CLOSEOUT, OPEN],
    // Why: The flow opens the pull request and the merge itself, so their own state stays.
    ["merge_queue", TO_LANE, LANE, LANE, OPEN],
    ["merge_queue", TO_LANE, CLOSEOUT, ["done", "done", "open", "open"], OPEN],
    ["awaiting_input", TO_LANE, LANE, LANE, OPEN],
    ["paused", ["queued", "running", "verifying"], IMPLEMENT, CLOSEOUT, OPEN],
    ["recovering", ["queued", "running"], IMPLEMENT, IMPLEMENT, OPEN],
    ["failed", ["queued", "running"], IMPLEMENT, ["failed", "open", "open", "open"], FAILED],
    ["failed", ["running", "verifying"], CLOSEOUT, ["done", "failed", "open", "open"], FAILED],
    [
      "manual",
      TO_LANE,
      ["done", "done", "done", "running"],
      ["done", "done", "done", "failed"],
      FAILED,
    ],
    ["failed", TO_LANE, LANE, ["done", "done", "failed", "open"], FAILED],
    ["completed", ["running", "verifying"], CLOSEOUT, ["done", "done", "skipped", "skipped"], OPEN],
    ["merged", TO_LANE, LANE, ["done", "done", "done", "done"], OPEN],
  ];
  const seen = new Set<WorkItemState>();
  for (const [at, [state, went, steps]] of cases.entries()) {
    seen.add(state);
    await db.work(`case-${at}`, [...went, state], steps);
  }
  await db.update();
  for (const [at, [state, , , steps, run]] of cases.entries()) {
    expect([state, await db.steps(`case-${at}`)]).toEqual([state, [...steps]]);
    expect([state, await db.run(`case-${at}`)]).toEqual([state, run]);
  }
  const rest: readonly WorkItemState[] = ["planning", "proposed", "cancelled"];
  expect(new Set([...seen, ...rest])).toEqual(new Set(WORK_ITEM_STATES));
});

test("work that nobody started keeps its steps, and the run of cancelled work ends", async () => {
  const db = await before();
  const open: Four = ["open", "open", "open", "open"];
  await db.work("proposed", ["proposed"], open);
  await db.work("cancelled", ["queued", "running", "cancelled"], IMPLEMENT);
  const plain: Four = ["skipped", "skipped", "skipped", "skipped"];
  await db.work("without", ["queued", "cancelled"], plain, { others: { tell: "running" } });
  await db.update();
  expect(await db.steps("proposed")).toEqual([...open]);
  expect(await db.run("proposed")).toEqual(OPEN);
  expect(await db.run("cancelled")).toEqual({ state: "stopped", closed: "stopped", ended: true });
  // Why: The flow went a way without a merge, and its other steps go on.
  expect(await db.run("without")).toEqual(OPEN);
});

test("a merge that a later step takes waits for its commit", async () => {
  const db = await before();
  const definition = {
    ...SHIPPED_FLOW,
    steps: {
      ...SHIPPED_FLOW.steps,
      tell: { use: "test/tell", with: {}, takes: { merged: "merge" }, optional: false },
    },
  };
  const others = { tell: "open" } as const;
  await db.work("later", [...TO_LANE, "merged"], LANE, { definition, others });
  await db.update();
  expect(await db.steps("later")).toEqual(["done", "done", "done", "ready"]);
});

test("each saved event says from which step to which the work went", async () => {
  const db = await before();
  await db.work("plain", [...TO_LANE, "merged"], null);
  await db.work(
    "asked",
    ["proposed", "queued", "running", "awaiting_input", "queued", "verifying", "paused", "failed"],
    null,
  );
  await db.update();
  expect(await db.events("plain")).toEqual([
    [null, "implement"],
    ["implement", "implement"],
    ["implement", "closeout"],
    ["closeout", "pull_request"],
    ["pull_request", "merge"],
  ]);
  expect(await db.events("asked")).toEqual([
    [null, null],
    [null, "implement"],
    ["implement", "implement"],
    ["implement", "implement"],
    ["implement", "implement"],
    ["implement", "closeout"],
    ["closeout", "closeout"],
    ["closeout", "closeout"],
  ]);
});

test("each step of saved work says which of the four it is, and where something was lost", async () => {
  const db = await before("work_step");
  const definition = {
    ...SHIPPED_FLOW,
    steps: {
      ...SHIPPED_FLOW.steps,
      tell: { use: "test/tell", with: {}, takes: {}, optional: true },
    },
  };
  const others = { tell: "open" } as const;
  await db.work("turn", ["queued", "running", "recovering"], IMPLEMENT, { definition, others });
  await db.work("checks", ["running", "verifying", "recovering"], CLOSEOUT, { definition, others });
  await db.work("lane", TO_LANE, LANE, { definition, others });
  await db.update();
  const steps = async (id: string) =>
    Object.fromEntries(
      (
        await db.read<{ name: string; work_step: string | null; interrupted: boolean }>(
          `SELECT name, work_step, interrupted FROM workflow_step WHERE run_id = 'run-${id}'`,
        )
      ).map((row) => [row.name, [row.work_step, row.interrupted]]),
    );
  const four = (lost?: string) => ({
    implement: ["implement", lost === "implement"],
    closeout: ["closeout", lost === "closeout"],
    pr: ["pull_request", false],
    merge: ["merge", false],
    tell: [null, false],
  });
  expect(await steps("turn")).toEqual(four("implement"));
  expect(await steps("checks")).toEqual(four("closeout"));
  expect(await steps("lane")).toEqual(four());
});
