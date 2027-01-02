import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import createPylon from "../packages/plugin-pylon/src";
import createWorkflowsPlugin from "../packages/plugin-workflows/src";
import type { MainFolder } from "../src/closeout-spec";
import { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  JobLoop,
  saveWorkflowSourceSteps,
  saveWorkflowTeamSteps,
  syncWorkspaceMember,
  workflowRunHeadsSteps,
  workflowRunSteps,
  type Db,
  type ExecutionAnswer,
} from "../src/db";
import { registerExecutions } from "../src/executions";
import { createOwnExtensions } from "../src/extensions/own";
import { setJournalSink } from "../src/journal";
import type { InstalledExtension } from "../src/plugin-packages";
import type { Event } from "../src/plugins";
import { createWorkflows, WORKFLOWS_FOLDER, type WorkflowOptions } from "../src/workflows";
import type { Definition } from "../src/workflows/definition";
import {
  again,
  close,
  decide,
  machine,
  personSteps,
  retry,
  write,
  type Run,
  type With,
} from "../src/workflows/runner";
import { mockHelperModel } from "./mock-helper-model";
import { serverPostgres, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { isSeededWork, seedWork } from "./plugin-rows-fixture";
import { examplePlugins } from "./workflow-plugins";

export const MONDAY = Date.UTC(2027, 0, 4, 7, 0);
export const example = (id: string) =>
  readFileSync(new URL(`./fixtures/workflows/${id}.yaml`, import.meta.url), "utf8");

export const plan = {
  ...{ title: "Fix the total", problem: "The total is empty", evidence: "Logs", scope: "Checkout" },
  ...{ accept: "The total shows", repository: "acme/commerce" },
};
export const report = { source: "Pylon", title: "Empty total", text: "It shows nothing" };
export const ticket = (route = "storefront", change: object = {}, key = "t1"): Event => ({
  ...{ key, about: { route }, gives: { ...report, ...change } },
});

type Said = object | string | Error;
/* Why: One answer for each question of the example plugin, by what its task says. */
export type Helper = Partial<
  Record<"cause" | "plan" | "answer", (prompt: string) => Said | Promise<Said>>
>;
const TASKS = {
  cause: "Find what causes this report",
  plan: "Write a plan that",
  answer: "Write an answer that",
} as const;
export const sure = { found: "A null price", end: "sure" };
const ANSWERS = { cause: () => sure, plan: () => plan, answer: () => ({ title: "T", text: "X" }) };

export async function openStore(connections = 1): Promise<{ db: Db; close(): Promise<void> }> {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  if (!base) return tempStore();
  const server = await serverPostgres(base, connections);
  return { db: server.store, close: server.close };
}

export type WorldOptions = {
  helper?: Helper;
  /* Invariant: Without it no provider is chosen, so the helper is off. */
  helperOff?: boolean;
  now?: number;
  connections?: number;
  machines?: "off" | "ask" | "automatic";
  limits?: WorkflowOptions["helper"]["limits"];
  tools?: WorkflowOptions["helper"]["tools"];
  sourceOf?: WorkflowOptions["sourceOf"];
};

/* Why: Real rows, files, plugins, runs, jobs and work. The model, the repository and the machines are pretend. */
export async function workflowWorld(
  files: Record<string, string>,
  {
    helper = {},
    helperOff,
    now = MONDAY,
    connections = 1,
    machines = "automatic",
    ...rest
  }: WorldOptions = {},
) {
  const { db, close: shut } = await openStore(connections);
  const dir = mkdtempSync(join(tmpdir(), "paws-workflows-"));
  const quiet = setJournalSink((line) => void journal.push(line));
  const journal: string[] = [];
  const clock = new FakeClock(now);
  const closing = new AbortController();
  const drains: Promise<void>[] = [];
  await seedWork(db);
  const repositories = ["acme/commerce", "acme/billing"];
  const connect = (workspaceId: string) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values(repositories.map((repository) => ({ workspaceId, repository, teamId: "" }))),
    );
  await connect("w");
  const team = (name: string, people = ["member"], allowed = repositories, workspaceId = "w") =>
    db.transaction((q) =>
      saveWorkflowTeamSteps(q, workspaceId, { name, people, repositories: allowed }),
    );
  for (const name of ["support", "quality", "operations"]) await team(name);
  await seed(db, (q) => q.orm.update(q.t.workflowTeam).set({ machines, machinesBy: "admin" }));
  await db.transaction((q) => saveWorkflowSourceSteps(q, "w", "acme/config"));

  const repository = {
    ...{ files: { ...files }, commit: "c1", problem: null as string | null },
    /* Why: Lets a test hold a read that has the files already. */
    held: null as Promise<void> | null,
    reads: 0,
  };
  const readFolder = async (): Promise<MainFolder> => {
    const { commit, problem, held } = repository;
    const found = Object.entries(repository.files).map(([id, text]) => ({
      ...{ path: `${WORKFLOWS_FOLDER}/${id}.yaml`, object: `${Bun.hash(text)}`, text },
    }));
    repository.reads++;
    await held;
    return problem === null
      ? { ok: true, commit, files: found }
      : ({ ok: false, message: problem } as MainFolder);
  };

  const model = mockHelperModel(db, "w");
  if (!helperOff) await model.enable();
  const asked: { is: keyof typeof TASKS; prompt: string }[] = [];
  const answering = { ...ANSWERS, ...helper };
  const host = {
    ...model.host,
    model: async ({ prompt }: { prompt: string }) => {
      if (prompt.includes("You can read more with these tools")) {
        const [said = { calls: [] }] = calls.splice(0, 1);
        return { value: JSON.stringify(said), tokens: 5 };
      }
      const is = (Object.keys(TASKS) as (keyof typeof TASKS)[]).find((one) =>
        prompt.includes(TASKS[one]),
      )!;
      asked.push({ is, prompt });
      const said = await answering[is](prompt);
      if (said instanceof Error) return { reason: "unavailable" as const };
      return { value: typeof said === "string" ? said : JSON.stringify(said), tokens: 10 };
    },
  };
  const calls: { calls: { tool: string; arguments: string }[] }[] = [];

  const plugins: InstalledExtension[] = [
    createWorkflowsPlugin(),
    createPylon(),
    ...examplePlugins(),
  ].map((one) => ({
    ...{ package: `@acme/${one.definition.name}`, label: one.definition.name, build: "one" },
    extension: one as never,
  }));
  const looks: string[] = [];

  /* Invariant: One control plane. It has its own memory and shares only the database. */
  async function plane(name: string, store: Db = db, stop = closing.signal) {
    const own = createOwnExtensions(store, dir, () => plugins);
    const service = createWorkflows({
      ...{ store, clock, own, readFolder },
      readMerge: async () => null,
      sourceOf: rest.sourceOf ?? (() => null),
      helper: {
        host: { ...host, store },
        tools: rest.tools ?? (async () => ({ definitions: [], call: async () => ({ text: "" }) })),
        openReader: () => ({ reader: {} as never, pathOf: (one) => one }),
        ...(rest.limits ? { limits: rest.limits } : {}),
      },
      machines: {
        repository: async () => ({
          ...{ profile: { agent: "claude", model: "m" }, commit: "a".repeat(40) },
        }),
        *stepSteps(q, { executionId, look }) {
          yield* q.exec(q.orm.select().from(q.t.workspace));
          looks.push(look.repository);
          return { dispatchId: executionId, until: clock.now() + look.minutes * 60_000 };
        },
      },
    });
    const loop = new JobLoop(store, clock, { workerId: name });
    await registerExecutions(store, loop, clock, service.kinds, stop);
    return {
      ...{ service, own },
      work: () => loop.tick(),
      drain() {
        const drained = (async () => {
          while (!closing.signal.aborted && (await loop.tick()));
        })();
        /* Why: A control plane on a store that stopped never ends, and takes no jobs either. */
        if (store === db) drains.push(drained);
        return drained;
      },
    };
  }
  const first = await plane("one");
  await first.service.read();

  /* Why: The second workspace of the same Paws, with the same files, person and team, but without a helper. */
  async function other() {
    await connect("other");
    await syncWorkspaceMember(db, {
      ...{ workspaceId: "other", userId: "member", role: "member", active: true },
      ...{ teamIds: [], now: 1 },
    });
    await team("support", ["member"], repositories, "other");
    await db.transaction((q) => saveWorkflowSourceSteps(q, "other", "acme/config"));
    await first.service.read();
  }

  const start = (plugin: string, trigger: string, event: Event, by = first, workspaceId = "w") =>
    by.service.start({ workspaceId, package: "", plugin }, trigger, event);
  const runs = async (workspaceId = "w") => {
    const heads = await db.run((q) =>
      workflowRunHeadsSteps(q, { workspaceId, teams: null, limit: 1_000 }),
    );
    return heads
      .filter(({ itemId }) => !isSeededWork(itemId))
      .toSorted(
        (a, b) =>
          a.createdAt - b.createdAt || a.version - b.version || (a.workflow < b.workflow ? 1 : -1),
      );
  };
  const run = async (id?: string): Promise<Run> => {
    const wanted = id ?? (await runs())[0]!.id;
    return (await db.run((q) => workflowRunSteps<Definition>(q, wanted)))!;
  };
  const look = async (id?: string) => {
    const { state, steps: rows } = await run(id);
    const steps = Object.fromEntries(Object.entries(rows).map(([one, row]) => [one, row.state]));
    return { state, steps, rows };
  };
  type How = (context: With, by: string) => Parameters<typeof personSteps>[3];
  const press = async (
    how: How,
    { by = "member", id, seen }: { by?: string; id?: string; seen?: number } = {},
  ) => {
    const { id: runId, workspaceId, revision } = await run(id);
    const context = await first.service.contextOf(workspaceId);
    const who = { workspaceId, runId, by, seen: seen ?? revision };
    const came = await db.transaction((q) => personSteps(q, context, who, how(context, by)));
    return came.kind === "saved" ? "saved" : came.reason;
  };
  type Who = Parameters<typeof press>[1];

  return {
    ...{ db, clock, dir, journal, repository, plugins, looks, asked, calls, model, plane, first },
    ...{ team, other, start, runs, run, look, press },
    drain: async (id?: string) => {
      await first.drain();
      return look(id);
    },
    /* Why: The helper's places come free by the real time, so a test that stops control planes frees them. */
    freeHelper: () => db.run((q) => q.exec(q.orm.update(q.t.helperUsage).set({ activeUntil: 0 }))),
    /* Why: Past every pause between two tries, but not past the day. */
    async drainTries(over: () => Promise<boolean> = async () => false) {
      for (let turn = 0; turn < 6; turn++) {
        await first.drain();
        if (await over()) return;
        clock.advance(60_000);
      }
    },
    decide: (step: string, choice: string, value: unknown = plan, who?: Who) =>
      press((context, by) => decide(context, step, by, { choice, value }), who),
    retry: (step: string, worked?: { gives: unknown }, who?: Who) =>
      press((context, by) => retry(context, step, by, worked), who),
    again: (step: string, hint?: string, who?: Who) =>
      press((context, by) => again(context, step, by, hint), who),
    write: (step: string, value: unknown, who?: Who) =>
      press((context, by) => write(context, step, by, value), who),
    machine: (step: string, go: boolean, who?: Who) => press((_, by) => machine(step, by, go), who),
    stop: (who?: Who) => press(() => close, who),
    async answer(step: string, came: ExecutionAnswer, id?: string) {
      const { execution } = (await run(id)).steps[step]!;
      return db.transaction((q) =>
        answerExecutionSteps(q, execution!, execution!, came, clock.now()),
      );
    },
    executions: (kind?: string) =>
      db.run((q) =>
        q.all(
          q.orm
            .select()
            .from(q.t.execution)
            .where(kind ? eq(q.t.execution.kind, kind) : undefined)
            .orderBy(q.t.execution.id),
        ),
      ),
    /* Invariant: The work that came from workflows, with when an agent started it. */
    work: () =>
      db
        .run((q) =>
          q.all(
            q.orm
              .select({
                ...{ id: q.t.workItem.id, title: q.t.workItem.title, state: q.t.workItem.state },
                ...{ key: q.t.workStart.idempotencyKey, startedAt: q.t.workStart.startedAt },
                ...{ startedBy: q.t.workStart.startedBy, workspaceId: q.t.workStart.workspaceId },
                version: q.t.workStart.version,
              })
              .from(q.t.workStart)
              .innerJoin(q.t.workItem, eq(q.t.workItem.id, q.t.workStart.itemId))
              .orderBy(q.t.workItem.id),
          ),
        )
        .then((all) => all.filter(({ key }) => key.startsWith("workflow:"))),
    /* Why: The next test gets the same database, and a control plane still at work would take its jobs. */
    async close() {
      closing.abort(new Error("The test is over."));
      await Promise.allSettled(drains);
      quiet();
      rmSync(dir, { recursive: true, force: true });
      await shut();
    },
  };
}
export type WorkflowWorld = Awaited<ReturnType<typeof workflowWorld>>;
