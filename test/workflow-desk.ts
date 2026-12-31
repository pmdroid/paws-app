import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import { sealSecret } from "../src/credentials";
import {
  claimNextJobSteps,
  completeJobSteps,
  EXECUTION_ENDED_QUEUE,
  EXECUTION_QUEUE,
  executionSteps,
  replaceSecretSteps,
  saveWorkflowSourceSteps,
  saveWorkflowTeamSteps,
  workflowRunHeadsSteps,
  workflowRunSteps,
  type Db,
  type Execution,
} from "../src/db";
import { workOnExecution } from "../src/executions";
import { createOwnExtensions } from "../src/extensions/own";
import type { InstalledExtension } from "../src/plugin-packages";
import type { Extension } from "../src/plugins/api";
import { bindingName } from "../src/settings";
import { createWorkflows, type WorkflowOptions } from "../src/workflows";
import { personRefusalSteps } from "../src/workflows/access";
import type { Definition } from "../src/workflows/definition";
import { decide, personSteps, type Run } from "../src/workflows/runner";
import { mockHelperModel } from "./mock-helper-model";
import { storePlugin } from "./packaged-plugin";
import { seed } from "./pglite-fixtures";
import { serverPostgres, tempStore } from "./pglite";
import { seedWork } from "./plugin-rows-fixture";

export const PACKAGE = "@acme/paws-desk";
export const SECRET = "an-example-secret-of-the-desk";

type Helper = WorkflowOptions["helper"];
type Plane = Readonly<{
  limits?: Helper["limits"];
  host?: Helper["host"];
  tools?: Helper["tools"];
}>;

/* Why: Several connections only exist on a real server. PGlite takes two transactions one after the other. */
async function openStore() {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  if (!base) return tempStore();
  const server = await serverPostgres(base, 4);
  return { db: server.store, close: server.close };
}

/* Invariant: The database, the files, the queue, the steps and the work are the real ones. Only the model and the repository with the files are pretended. */
export async function deskWorld(extension: Extension, ...files: string[]) {
  const { db, close: shut } = await openStore();
  const dir = mkdtempSync(join(tmpdir(), "paws-desk-"));
  const clock = new FakeClock(Date.now());
  await seedWork(db);
  for (const repository of ["acme/app", "acme/web"])
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceRepository).values({ workspaceId: "w", repository, teamId: "t" }),
    );
  await db.transaction(function* (q) {
    yield* saveWorkflowSourceSteps(q, "w", "acme/config");
    yield* saveWorkflowTeamSteps(q, "w", {
      ...{ name: "support", people: ["admin", "member"] },
      repositories: ["acme/app", "acme/web"],
    });
  });
  const installed: InstalledExtension = {
    ...{ package: PACKAGE, label: "Desk", build: "one", extension },
  };
  await storePlugin(
    db,
    { package: PACKAGE, version: "1.0.0", kind: "extension", id: "desk", sha256: "one" } as never,
    new Uint8Array(1),
    1,
  );
  const name = bindingName("w", "extension:desk", "token", "desk-token");
  await db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, SECRET), 0));
  const model = mockHelperModel(db, "w");

  /* Why: Each control plane has its own memory and shares only the database. */
  const plane = ({ limits, host = model.host, tools }: Plane = {}) => {
    const workflows = createWorkflows({
      ...{ store: db, clock, own: createOwnExtensions(db, dir, () => [installed]) },
      readMerge: async () => null,
      readFolder: async () => ({
        ...{ ok: true, commit: "c1" },
        files: files.map((text, place) => ({
          ...{ path: `.paws/workflows/support/desk-${place}.yaml`, object: `file-${place}`, text },
        })),
      }),
      helper: {
        host,
        tools: tools ?? (async () => ({ definitions: [], call: async () => ({ text: "" }) })),
        openReader: () => ({ reader: {} as never, pathOf: () => "" }),
        limits: { busyMs: 1, ...limits },
      },
      machines: {} as never,
    });
    const claim = (queue: string) =>
      db.run((q) =>
        claimNextJobSteps(q, {
          ...{ now: clock.now(), queues: [queue], leaseMs: 600_000, workerId: "w" },
        }),
      );
    /* Invariant: One execution that waits. False means that none does. */
    const pass = async (signal = new AbortController().signal) => {
      const job = await claim(EXECUTION_QUEUE);
      if (job) await workOnExecution(db, clock, workflows.kinds, job, signal);
      return !!job;
    };
    const wake = async () => {
      for (let job = await claim(EXECUTION_ENDED_QUEUE); job;) {
        const { execution: id } = job.payload as { execution: string };
        const execution = (await db.run((q) => executionSteps(q, id))) as Execution;
        await workflows.kinds[execution.kind]!.ended!(execution);
        const done = job;
        await db.run((q) => completeJobSteps(q, done, clock.now()));
        job = await claim(EXECUTION_ENDED_QUEUE);
      }
    };
    const work = async () => {
      while (await pass()) await wake();
      await wake();
    };
    /* Why: The clock stands still, and IDs of the same moment have no order. */
    const start = (key: string, gives: unknown) => {
      clock.advance(1);
      return workflows.start({ workspaceId: "w", plugin: "desk" } as never, "ticket", {
        ...{ key, about: {}, gives },
      });
    };
    return { workflows, pass, wake, work, start };
  };
  const one = plane();
  await one.workflows.read();

  const runs = async () => {
    const heads = await db.run((q) =>
      workflowRunHeadsSteps(q, { workspaceId: "w", teams: null, limit: 100 }),
    );
    return Promise.all(
      heads.map(
        async ({ id }) => (await db.run((q) => workflowRunSteps<Definition>(q, id))) as Run,
      ),
    );
  };
  const runOf = async (id: string) =>
    (await db.run((q) => workflowRunSteps<Definition>(q, id))) as Run;
  const press = async (runId: string, by: string, choice: string, value?: unknown) => {
    const run = await runOf(runId);
    const context = await one.workflows.contextOf("w");
    const given = { choice, value: value ?? run.input };
    const came = await db.transaction((q) =>
      personSteps(
        ...([q, context, { workspaceId: "w", runId, by, seen: run.revision }] as const),
        (tx, held) => personRefusalSteps(tx, held, by),
        decide(context, "decide", by, given),
      ),
    );
    return came.kind === "saved" ? "saved" : came.reason;
  };
  const executions = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.execution).orderBy(q.t.execution.id)));
  return {
    ...{ ...one, db: db as Db, clock, model, plane, runs, runOf, press, executions },
    async close() {
      await shut();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type Desk = Awaited<ReturnType<typeof deskWorld>>;
