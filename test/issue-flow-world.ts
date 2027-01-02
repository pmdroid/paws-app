import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  applyWorkItemEvent,
  applyWorkItemEventSteps,
  askDeliverySteps,
  beginImplementRun,
  FLOW_QUEUE,
  getWorkItemSteps,
  JobLoop,
  listWorkItems,
  markCloseoutAcceptedSteps,
  newestFlowSteps,
  PULL_EXECUTION,
  recordItemCandidateSteps,
  recordItemPullRequestSteps,
  saveWorkflowTeamSteps,
  setWorkflowTeamMachinesSteps,
  settleExecutionSteps,
  wakeFlowSteps,
  workStartSteps,
  type Db,
  type Q,
  type WorkflowRunRow,
} from "../src/db";
import { Refused, registerExecutions } from "../src/executions";
import type { WorkflowRunPage } from "../src/dashboard";
import { flowHoldSteps } from "../src/issue-flows";
import {
  contract,
  Merged,
  one,
  Passed,
  Pull,
  step,
  Work,
  works,
  type Extension,
  type WorkflowKit,
} from "../src/plugins";
import { createRunSights, createWorkflows, type WorkflowOptions } from "../src/workflows";
import type { Definition } from "../src/workflows/definition";
import { createPeople } from "../src/workflows/people";
import { close, decide, machine, personSteps, retry, type Run } from "../src/workflows/runner";
import { startWorkFromIssue } from "../src/work-start";
import type { IssueStart } from "../src/work-start/from-issue";
import { serverPostgres, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { withNewIssues } from "./tracker-settings";

export const FLOWS = join(import.meta.dir, "fixtures/issue-flows");
export const flowFile = (name: string) => readFileSync(join(FLOWS, `${name}.yaml`), "utf8");
export const START = 1_700_000_000_000;
export const REPOSITORY = "acme/widgets";
export const actor = (userId: string) => ({ workspaceId: "workspace", userId });

const catalog = (name: string) => {
  const [owner, repo] = name.split("/") as [string, string];
  const remoteUrl = `https://github.com/${name}.git`;
  return { repository: name, owner, repo, remoteUrl, defaultBranch: "main", refreshedAt: 1 };
};

export async function issueStore(connections = 1): Promise<{ db: Db; close(): Promise<void> }> {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const opened =
    base && connections > 1 ? await serverPostgres(base, connections) : await tempStore();
  const db = "store" in opened ? opened.store : opened.db;
  const people = ["ada", "bo", "cy"];
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        people.map((id) => ({
          ...{ id, linearUserId: `linear-${id}`, name: id, email: `${id}@example.test` },
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        people.map((userId) => ({
          ...{ workspaceId: "workspace", userId, role: userId === "ada" ? "admin" : "member" },
          ...{ source: "linear", active: 1, checkedAt: 1 },
        })),
      ),
    (q) => q.orm.insert(q.t.repositoryCatalog).values([catalog(REPOSITORY), catalog("acme/api")]),
  );
  return { db, close: () => opened.close() };
}

type Change = z.output<typeof Passed.schema>;
const Looked = contract("looked@1", z.strictObject({ commit: z.string() }));
const Told = contract("told@1", z.strictObject({ merged: z.string() }));

export type Files = Readonly<Record<string, string>>;

type WorldOptions = Readonly<{
  connections?: number;
  plugins?: readonly Extension[];
  sourceOf?: WorkflowOptions["sourceOf"];
  hostOf?: (db: Db) => WorkflowOptions["helper"]["host"];
  /* Invariant: Says whether work that begins in Paws gets a tracker issue. Without it, no tracker is there. */
  newIssues?: Q["newIssues"];
}>;

/* Invariant: One workspace with a configuration repository, and as many control planes as a test wants. */
export async function issueWorld(
  files: Files | null,
  { connections = 1, plugins = [], sourceOf = () => null, hostOf, newIssues }: WorldOptions = {},
) {
  const { db: opened, close: end } = await issueStore(connections);
  const db = newIssues ? withNewIssues(opened, newIssues) : opened;
  const clock = new FakeClock(START);
  const told: string[] = [];
  const looked: string[] = [];
  let lookFails = false;
  let afterFails = false;
  let whileLooking: (() => Promise<unknown>) | null = null;
  let folder: Files = files ?? {};
  let merged: string | null = null;
  const lookAt = (of: typeof Passed | typeof Pull) =>
    step([], {
      title: "Look at the change",
      takes: { change: one<Change>(of) },
      gives: Looked,
      choices: () => ["go"],
      run: async (_, { takes: { change } }) => {
        if (lookFails) throw new Refused("The look failed.");
        looked.push(change.commit);
        const meanwhile = whileLooking;
        whileLooking = null;
        await meanwhile?.();
        return { gives: { commit: change.commit }, choice: "go" };
      },
    });
  const agentAt = (of: typeof Passed | typeof Pull) =>
    works({
      title: "An agent looks at the change",
      takes: { change: one<Change>(of) },
      gives: Looked,
      choices: () => ["go"],
      agent: {
        where: (_, [repository]) => ({ repository: repository ?? null, minutes: 10 }),
        answer: z.strictObject({ commit: z.string() }),
        question: () => ({ task: "Is it right?", data: "" }),
        settle: ({ commit }) => ({ gives: { commit }, choice: "go" }),
      },
    });
  const parts = {
    steps: {
      after: step([], {
        title: "Tell what was merged",
        takes: { merged: one(Merged) },
        gives: Told,
        run: async (_, { takes }) => {
          if (afterFails) throw new Refused("The server refused the key.");
          told.push(takes.merged.merged);
          return { gives: { merged: takes.merged.merged } };
        },
      }),
      look: lookAt(Passed),
      "look-pull": lookAt(Pull),
      agent: agentAt(Passed),
      "agent-pull": agentAt(Pull),
      plan: step([], {
        title: "Plan it",
        takes: { issue: one(Work) },
        gives: Work,
        run: async (_, { takes: { issue } }) => ({
          gives: { ...issue, text: `Planned: ${issue.text}`, flag: "colour-sort" },
        }),
      }),
      flag: step([], {
        title: "Name a flag",
        takes: { issue: one(Work) },
        gives: Work,
        run: async (_, { takes: { issue } }) => ({ gives: { ...issue, flag: "colour-sort" } }),
      }),
    },
  } satisfies WorkflowKit;
  const installed = [{ definition: { name: "test" }, workflows: parts }, ...plugins].map(
    (extension) => ({ extension }),
  );
  const own = {
    list: () => installed,
    ready: async () => ({ values: {} }),
    stepHostOf: (_: unknown, call: { given: object }) => ({ ...call, ...call.given }),
  } as unknown as WorkflowOptions["own"];

  async function plane(name = "one", { stopped = false, store = db } = {}) {
    const workflows = createWorkflows({
      ...{ store, clock, own },
      readFolder: async () => ({
        ...{ ok: true as const, commit: "c".repeat(40) },
        files: Object.entries(folder).map(([path, text]) => ({
          ...{ path: `.paws/workflows/${path}`, object: String(Bun.hash(text)), text },
        })),
      }),
      sourceOf,
      readMerge: async () =>
        merged === null
          ? null
          : {
              ...{ repositoryOwner: "acme", repositoryName: "widgets", pullNumber: 7 },
              ...{ pullUrl: "https://example.test/7", mergeSha: merged },
            },
      helper: {
        host: hostOf?.(db) ?? {},
        tools: {},
        openReader: () => ({}),
      } as unknown as WorkflowOptions["helper"],
      /* Why: The machine of an agent gets the command, and the test gives the answer. */
      machines: {
        repository: async () => ({
          ...{ profile: { agent: "claude", model: "opus" }, commit: "c".repeat(40) },
        }),
        *stepSteps(_, { executionId }) {
          yield* [];
          return { dispatchId: `sent-${executionId}`, until: clock.now() + 600_000 };
        },
      },
    });
    const loop = new JobLoop(store, clock, { workerId: name });
    await registerExecutions(store, loop, clock, workflows.kinds, new AbortController().signal);
    if (!stopped)
      loop.register(FLOW_QUEUE, (job) => workflows.follow((job.payload as { run: string }).run));
    return {
      workflows,
      async settle() {
        while (await loop.tick());
      },
    };
  }
  const main = await plane();
  const write = async (next: Files) => {
    folder = next;
    await main.workflows.read();
  };
  if (files) {
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workflowSource)
        .values({ workspaceId: "workspace", repository: "acme/mono" }),
    );
    await write(files);
  }

  /* Invariant: A team whose files lie in a folder with its name, and whose people may start machines. */
  const team = (name: string) =>
    db.transaction(function* (q) {
      const people = ["ada", "bo", "cy"];
      yield* saveWorkflowTeamSteps(q, "workspace", { name, people, repositories: [REPOSITORY] });
      const ask = { machines: "ask", by: "ada", now: clock.now() } as const;
      yield* setWorkflowTeamMachinesSteps(q, { ...ask, workspaceId: "workspace", name });
    });
  const runs = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.workflowRun).orderBy(q.t.workflowRun.version)));
  const items = () => listWorkItems(db);
  const itemOf = async (key: string) => {
    const [item] = (await items()).filter((row) => (row.issue?.key ?? row.key) === key).slice(-1);
    if (!item) throw new Error(`No work for ${key}`);
    return item;
  };
  const runOf = async (key: string) => {
    const { id } = await itemOf(key);
    return (await db.run((q) => newestFlowSteps<Definition>(q, id))) as WorkflowRunRow<Definition>;
  };
  const press = async (
    key: string,
    by: string,
    how: (
      run: Run,
      context: Awaited<ReturnType<typeof main.workflows.contextOf>>,
    ) => Parameters<typeof personSteps>[3],
    seen?: number,
    store = db,
  ) => {
    const run = await runOf(key);
    const context = await main.workflows.contextOf("workspace");
    return store.transaction((q) =>
      personSteps(
        q,
        context,
        { workspaceId: "workspace", runId: run.id, by, seen: seen ?? run.revision },
        how(run, context),
      ),
    );
  };
  return {
    /* Invariant: Happens once, while the next look runs. */
    whileLooking(happens: () => Promise<unknown>) {
      whileLooking = happens;
    },
    lookFails(fails: boolean) {
      lookFails = fails;
    },
    afterFails(fails: boolean) {
      afterFails = fails;
    },
    ...{ db, clock, end, told, looked, plane, team, write, runs, items, itemOf, runOf },
    workflows: main.workflows,
    sights: createRunSights(main.workflows),
    settle: () => main.settle(),
    mergedAt(sha: string | null) {
      merged = sha;
    },
    /* Invariant: The page of the run as ada, an admin, sees it. */
    page: async (key: string) => {
      const { id } = await runOf(key);
      const contextOf = () => main.workflows.contextOf("workspace");
      const people = createPeople({ store: db, own, contextOf });
      const viewer = { workspaceId: "workspace", userId: "ada", keys: [] };
      return (await people.read(viewer, id)) as WorkflowRunPage;
    },
    startOf: async (key: string) => {
      const { id } = await itemOf(key);
      return (await db.run((q) => workStartSteps(q, id)))!;
    },
    hand: (key: string, more: Partial<IssueStart> = {}, by = "bo") =>
      startWorkFromIssue(db, issue(key, { owner: actor(by), ...more }), {
        now: () => clock.now(),
        workUrl: (item) => `https://paws.test/issues/${item}`,
        flowsUrl: () => "https://paws.test/workflows",
      }),
    /* Invariant: Presses a button under what the step shows now, unless the test looked at an older page. */
    answer: (key: string, id: string, choice: string, by = "bo", seen?: Run, store = db) =>
      press(
        key,
        by,
        (now, context) => {
          const { steps, definition } = seen ?? now;
          const value = steps[definition.steps[id]!.takes.show as string]!.gives;
          return decide(context, id, by, { choice, value });
        },
        seen?.revision,
        store,
      ),
    decide: (key: string, choice: string, by = "bo", value?: unknown, seen?: number) =>
      press(
        key,
        by,
        (run, context) => decide(context, "go", by, { choice, value: value ?? run.input }),
        seen,
      ),
    retry: (key: string, step_: string, by = "ada") =>
      press(key, by, (_, context) => retry(context, step_, by)),
    startMachine: (key: string, step_: string, by = "ada", store = db) =>
      press(key, by, () => machine(step_, by, true), undefined, store),
    agentSays: (execution: string, commit: string, store = db) =>
      store.transaction((q) =>
        answerExecutionSteps(
          q,
          execution,
          `sent-${execution}`,
          { result: { answer: { commit } } },
          clock.now(),
        ),
      ),
    stop: (key: string, by = "ada") => press(key, by, () => close),
  };
}
export type IssueWorld = Awaited<ReturnType<typeof issueWorld>>;

/* Invariant: Takes the work of one issue through the engine, without an agent and without a code host. */
export async function workOn(world: IssueWorld, key: string, baseSha = "base") {
  const { id } = await world.itemOf(key);
  const now = () => world.clock.now();
  const event = (name: Parameters<typeof applyWorkItemEvent>[2]) =>
    applyWorkItemEvent(world.db, id, name, { now: now() });
  const commit = (sha: string) =>
    world.db.transaction((q) =>
      recordItemCandidateSteps(
        q,
        { itemId: id, sha, branch: `paws/${key}`, recordedAt: now() },
        { start: false },
      ),
    );
  const states = async (): Promise<Record<string, string>> => {
    await world.settle();
    const { steps } = await world.runOf(key);
    return Object.fromEntries(Object.entries(steps).map(([step_, { state }]) => [step_, state]));
  };
  return {
    ...{ id, event, commit, states },
    begin: () => beginImplementRun(world.db, id, now(), { phase: "running", baseSha, turn: 1 }),
    /* Invariant: Closeout lets exactly this commit pass, as `acceptCloseout` saves it. */
    pass: (sha: string) =>
      world.db.transaction(function* (q) {
        yield* recordItemCandidateSteps(
          q,
          { itemId: id, sha, branch: `paws/${key}`, recordedAt: now() },
          { start: false },
        );
        if ((yield* getWorkItemSteps(q, id))!.state === "verifying")
          yield* applyWorkItemEventSteps(q, id, "closeout_accepted", { now: now() });
        yield* markCloseoutAcceptedSteps(q, id, sha, now());
        yield* wakeFlowSteps(q, id, `accepted:${sha}`, now());
      }),
    /* Invariant: `early` is the draft that only lets CI look at a commit that Closeout didn't let pass yet. */
    publish: (head: string, how: { early?: true } = {}) =>
      world.db.transaction(function* (q) {
        const input = { itemId: id, repository: REPOSITORY, branch: `paws/${key}`, head, ...how };
        const call = yield* askDeliverySteps(q, PULL_EXECUTION, input, now());
        const pullUrl = "https://example.test/7";
        const came = { outcome: "published", number: 7, url: pullUrl };
        yield* settleExecutionSteps(q, call, came, now());
        yield* recordItemPullRequestSteps(q, {
          ...{ itemId: id, pullNumber: 7, pullUrl, openedAt: now() },
          published: { head, line: "" },
        });
      }),
    hold: (at: "pull" | "merge", head: string) =>
      world.db.transaction((q) => flowHoldSteps(q, id, at, head)),
  };
}

let events = 0;
export const issue = (key: string, more: Partial<IssueStart> = {}): IssueStart => ({
  instance: "fake",
  eventKey: `event-${++events}`,
  issue: { provider: "fake", externalId: `id-${key}`, key, url: `https://tracker.test/${key}` },
  repository: REPOSITORY,
  brief: { key, title: `Sort ${key}`, description: "Sort it by colour.", labels: [] },
  owner: actor("bo"),
  ...more,
});
export const labelled = (key: string, ...labels: string[]): Partial<IssueStart> => ({
  brief: { key, title: `Sort ${key}`, description: "Sort it by colour.", labels },
});
