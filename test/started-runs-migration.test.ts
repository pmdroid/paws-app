import { afterEach, expect, test } from "bun:test";
import { ULID_PATTERN, WORK_ITEM_STATES, type WorkItemState } from "../src/core";
import { insertQueuedItem, newestFlowSteps } from "../src/db";
import { issueWork, MOST_TEXT, SHIPPED, SHIPPED_FLOW } from "../src/issue-flows";
import { beforeMigration } from "./before-migration";
import { tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const text = (value: unknown) =>
  value === null
    ? "NULL"
    : `'${(typeof value === "string" ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;

async function before() {
  const db = await beforeMigration("runs_for_started_work");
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
    insert,
    async item(id: string, state: WorkItemState, more: Record<string, unknown> = {}) {
      await insert("work_item", {
        ...{ id, delegation_id: id, session_id: id, title: `Title of ${id}`, state },
        ...{ branch_name: `paws/${id}`, position: 0, created_at: 1, ...more },
      });
    },
    start: (id: string, more: Record<string, unknown> = {}) =>
      insert("work_start", {
        ...{ item_id: id, workspace_id: "w", idempotency_key: id, mode: "code" },
        ...{ repository: "acme/widgets", proposed_by: "bo", proposed_at: 1 },
        ...{ started_by: "bo", started_at: 2, ...more },
      }),
    async went(id: string, ...states: WorkItemState[]) {
      for (const [at, state] of states.entries())
        await insert("work_item_event", {
          ...{ item_id: id, version: at + 1, at: at + 1, event: "test" },
          ...{ from_state: states[at - 1] ?? "proposed", to_state: state },
        });
    },
    runs: () => db.read<Run>(`SELECT * FROM workflow_run ORDER BY item_id, version`),
    steps: async () => {
      const rows = await db.read<{ item: string; name: string; state: string; by: string | null }>(
        `SELECT r.item_id AS item, s.name, s.state, s.by FROM workflow_step s
         JOIN workflow_run r ON r.id = s.run_id WHERE r.ended_at IS NULL`,
      );
      return Object.fromEntries(
        [...Map.groupBy(rows, ({ item }) => item)].map(([item, steps]) => [
          item,
          ["implement", "closeout", "pr", "merge"].map(
            (name) => steps.find((step) => step.name === name)?.state,
          ),
        ]),
      );
    },
    jobs: () =>
      db.read<{ payload: { run: string } }>("SELECT * FROM job WHERE queue = 'workflows.item'"),
  };
}
type Run = {
  id: string;
  item_id: string;
  workspace_id: string;
  version: number;
  definition: unknown;
  input: unknown;
  ended_at: number | null;
};

const WITH_AGENT = ["running", "open", "open", "open"];
const IN_CLOSEOUT = ["done", "running", "open", "open"];
const IN_LANE = ["done", "done", "open", "open"];
const PLACED: Readonly<Record<WorkItemState, readonly string[] | null>> = {
  planning: null,
  proposed: null,
  queued: WITH_AGENT,
  running: WITH_AGENT,
  recovering: IN_CLOSEOUT,
  awaiting_input: IN_LANE,
  verifying: IN_CLOSEOUT,
  merge_queue: IN_LANE,
  paused: IN_CLOSEOUT,
  manual: IN_LANE,
  failed: WITH_AGENT,
  completed: null,
  merged: null,
  cancelled: null,
};
/* Invariant: The states before, where the state itself doesn't say the step. */
const WENT: Readonly<Partial<Record<WorkItemState, readonly WorkItemState[]>>> = {
  recovering: ["queued", "running", "verifying", "recovering"],
  awaiting_input: ["queued", "running", "verifying", "merge_queue", "awaiting_input"],
  paused: ["queued", "running", "verifying", "awaiting_input", "paused"],
  manual: ["running", "verifying", "merge_queue", "failed", "manual"],
  failed: ["verifying", "queued", "failed"],
};

test("each started work that has not ended gets one run at its step", async () => {
  const db = await before();
  const expected: Record<string, readonly string[]> = {};
  const ids: string[] = [];
  for (const state of WORK_ITEM_STATES)
    for (const issue of [false, true])
      for (const sub of [false, true]) {
        const id = [state, issue ? "issue" : "own", sub ? "sub" : "parent"].join("-");
        await db.item(id, state, {
          ...(issue && {
            ...{ issue_provider: "fake", issue_external_id: id, issue_key: id },
            issue_url: `https://tracker.test/${id}`,
          }),
          ...(sub && { parent_item_id: id.replace(/sub$/, "parent") }),
        });
        const began = state !== "planning" && state !== "proposed";
        await db.start(id, began ? {} : { started_at: null, started_by: null });
        await db.went(id, ...(WENT[state] ?? []));
        if (PLACED[state]) expected[id] = PLACED[state];
        ids.push(id);
      }
  await db.update();

  expect(await db.steps()).toEqual(expected as never);
  const runs = await db.runs();
  expect(runs.map((run) => run.item_id)).toEqual(Object.keys(expected).sort());
  for (const run of runs) {
    expect(run.id).toMatch(ULID_PATTERN);
    const link = run.item_id.includes("-issue-")
      ? { link: `https://tracker.test/${run.item_id}` }
      : {};
    expect(run).toMatchObject({
      ...{ workspace_id: "w", workflow: SHIPPED, team: null, commit: null, why: "shipped" },
      ...{ subject: `paws:${run.item_id}`, version: 1, trigger: "paws/issue", state: "running" },
      ...{ content: "started-before-runs", closed: null, ended_at: null },
      input: {
        value: { title: `Title of ${run.item_id}`, text: "", repository: "acme/widgets", ...link },
      },
    });
  }
  /* Invariant: One job for each run, which takes in the commits. */
  expect((await db.jobs()).map(({ payload }) => payload.run).sort()).toEqual(
    runs.map(({ id }) => id).sort(),
  );
  const by = await db.read("SELECT DISTINCT name, by FROM workflow_step ORDER BY name");
  expect(by).toEqual([
    { name: "closeout", by: null },
    { name: "implement", by: "bo" },
    { name: "merge", by: null },
    { name: "pr", by: null },
  ]);
}, 60_000);

test("the flow in the SQL is the built-in flow", async () => {
  const db = await before();
  await db.item("a", "running");
  await db.update();
  expect((await db.runs())[0]!.definition).toEqual(JSON.parse(JSON.stringify(SHIPPED_FLOW)));
}, 60_000);

test("the work that tests put in by hand begins on the built-in flow too", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await insertQueuedItem(db, { id: "a" });
  const run = await db.run((q) => newestFlowSteps(q, "a"));
  expect(run).toMatchObject({ workflow: SHIPPED, subject: "paws:a" });
  expect(run!.definition).toEqual(SHIPPED_FLOW);
});

test("the text of the work stays as it is written, and only its beginning when it is long", async () => {
  const db = await before();
  const title = `It's "quoted" \\ and {"value": 1} 🐾`;
  const brief = (description: string, acceptanceCriteria: string | null) => ({
    issue: { source: null, issueId: "x", identifier: "X", title, description, acceptanceCriteria },
    epic: null,
  });
  const works = {
    quoted: brief(`O'Reilly\n\t"said" \\n $1 %s\n\n${title}`, 'It "works"'),
    long: brief("a".repeat(MOST_TEXT + 10), "Never seen"),
    plain: brief("Only this", null),
  };
  for (const [id, value] of Object.entries(works)) {
    await db.item(id, "running", { title, brief: value });
    await db.start(id);
  }
  await db.update();
  for (const { item_id, input } of await db.runs()) {
    const item = { id: item_id, title, issue: null, brief: works[item_id as keyof typeof works] };
    const { work } = issueWork({ item, start: { workspaceId: "w", repository: "acme/widgets" } });
    expect(input).toEqual({ value: work });
  }
}, 60_000);

test("older work without a saved start gets its workspace, its person and its repository", async () => {
  const db = await before();
  await db.insert("workspace", {
    ...{ id: "w2", linear_organization_id: "org2", name: "Other", created_at: 1 },
  });
  await db.insert("linear_session", {
    ...{ session_id: "s", organization_id: "org2", created_at: 1 },
  });
  await db.item("linear", "running", { session_key: "s", owner_user_id: "ada" });
  await db.insert("work_item_repository", {
    ...{ item_id: "linear", owner: "acme", repo: "api", remote_url: "https://git.test/api" },
  });
  await db.item("folder", "verifying");
  await db.start("folder", { repository: null, workspace_id: "w2" });
  await db.insert("work_item_repository", {
    ...{ item_id: "folder", owner: "local:01", repo: "", remote_url: "/tmp/api" },
  });
  await db.item("nowhere", "running");
  await db.update();
  const runs = await db.runs();
  expect(runs.map((run) => [run.item_id, run.workspace_id, run.input])).toEqual([
    ["folder", "w2", { value: { title: "Title of folder", text: "", repository: "local:01" } }],
    ["linear", "w2", { value: { title: "Title of linear", text: "", repository: "acme/api" } }],
  ]);
  const by = await db.read(
    `SELECT r.item_id, s.by FROM workflow_step s JOIN workflow_run r ON r.id = s.run_id
     WHERE s.name = 'implement' ORDER BY 1`,
  );
  expect(by).toEqual([
    { item_id: "folder", by: "bo" },
    { item_id: "linear", by: "ada" },
  ]);
}, 60_000);

test("an open run stays as it is, an ended one gets a newer one, and once more adds nothing", async () => {
  const db = await before();
  const run = (id: string, more: Record<string, unknown>) =>
    db.insert("workflow_run", {
      ...{ id, workspace_id: "w", workflow: SHIPPED, trigger: "paws/issue", definition: {} },
      ...{ input: {}, content: "c", state: "running", created_at: 1, updated_at: 1, ...more },
    });
  await db.item("has", "verifying");
  await db.start("has");
  await run("open", { item_id: "has", subject: "paws:has", version: 1 });
  await db.insert("workflow_step", { run_id: "open", name: "implement", state: "done" });
  await db.item("had", "running");
  await db.start("had");
  for (const version of [1, 2])
    await run(`replaced-${version}`, {
      ...{ item_id: "had", subject: "paws:had", version, state: "replaced", ended_at: 1 },
      closed: "replaced",
    });
  const held = async () => ({
    runs: await db.runs(),
    steps: await db.read("SELECT * FROM workflow_step ORDER BY run_id, name"),
    jobs: await db.jobs(),
  });
  const was = await held();
  await db.update();
  const now = await held();
  const added = now.runs.filter(({ id }) => !was.runs.some((one) => one.id === id));
  expect(added.map((one) => [one.item_id, one.version])).toEqual([["had", 3]]);
  const id = added[0]!.id;
  expect(now.runs.filter((one) => one.id !== id)).toEqual(was.runs);
  expect(now.steps.filter((one) => (one as { run_id: string }).run_id !== id)).toEqual(was.steps);
  expect(now.jobs.map(({ payload }) => payload.run)).toEqual([id]);

  await db.again();
  expect(await held()).toEqual(now);
}, 60_000);

test("follow-ups that were saved before stay without a tracker issue", async () => {
  const db = await beforeMigration("work_issue");
  closers.push(db.close);
  for (const id of ["found", "asked"])
    await db.exec(
      `INSERT INTO work_start (item_id, workspace_id, idempotency_key, mode, repository, proposed_by, proposed_at)
       VALUES ('${id}', 'w', '${id}', 'code', 'acme/widgets', 'bo', 1)`,
    );
  await db.exec(
    `INSERT INTO item_filed_issue (item_id, source_kind, source_ref, identifier, title, started, filed_at)
     VALUES ('origin', 'item', 'found', 'PAWS-2', 'Found', false, 1)`,
  );
  await db.update();
  expect(await db.read("SELECT item_id, in_paws FROM work_start ORDER BY item_id")).toEqual([
    { item_id: "asked", in_paws: false },
    { item_id: "found", in_paws: true },
  ]);
});
