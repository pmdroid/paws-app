import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  answerExecutionSteps,
  awayExecutionSteps,
  beginExecutionSteps,
  cancelExecutionSteps,
  claimNextJobSteps,
  executionSteps,
  EXECUTION_QUEUE,
  retryExecutionSteps,
  saveExecutionSteps,
  startExecutionSteps,
  type Db,
  type Execution,
  type ExecutionClaim,
  type NewExecution,
} from "../src/db";
import { workOnExecution, type ExecutionKind, type SendExecution } from "../src/executions";
import { serverPostgres, tempStore } from "./pglite";

export const LEASE = 30_000;
export const never = new AbortController().signal;
const stores: { close(): Promise<void> }[] = [];

export async function closeStores() {
  for (const store of stores.splice(0)) await store.close();
}

export async function open(connections = 1): Promise<Db> {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  let db: Db;
  if (base) {
    const server = await serverPostgres(base, connections);
    stores.push(server);
    db = server.store;
  } else {
    const store = await tempStore();
    stores.push(store);
    db = store.db;
  }
  await db.run(function* (q) {
    yield* q.exec(q.orm.insert(q.t.workspace).values({ id: "w", name: "W", createdAt: 1 }));
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "u", name: "U", email: "u@example.com", linearUserId: "lin-u" }),
    );
  });
  return db;
}

export const wanted = (key: string, more: Partial<NewExecution> = {}): NewExecution => ({
  workspaceId: "w",
  team: null,
  kind: "step",
  key,
  input: { b: 2, a: 1 },
  changes: false,
  allowedBy: null,
  limitMs: 60_000,
  ...more,
});

export function bench(db: Db, clock = new FakeClock(1_000)) {
  const start = (key: string, more?: Partial<NewExecution>) =>
    db.transaction((q) => startExecutionSteps(q, wanted(key, more), clock.now()));
  const read = async (id: string) => (await db.run((q) => executionSteps(q, id))) as Execution;
  const jobs = (key: string) =>
    db.run((q) => q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, key))));
  const claim = (workerId = "w") =>
    db.run((q) =>
      claimNextJobSteps(q, {
        now: clock.now(),
        queues: [EXECUTION_QUEUE],
        leaseMs: LEASE,
        workerId,
      }),
    );
  const pass = async (run: ExecutionKind["run"]) => {
    const job = await claim();
    if (!job) return false;
    await workOnExecution(db, clock, { step: { run }, merge: { run } }, job, never);
    return true;
  };
  const send = (sending: SendExecution, dispatchId: string, ms = 60_000) =>
    db.transaction((q) => sending(q, { dispatchId, until: clock.now() + ms }));
  const away = (held: ExecutionClaim, dispatchId: string, ms = 60_000) =>
    db.transaction((q) =>
      awayExecutionSteps(q, held, { dispatchId, until: clock.now() + ms }, clock.now()),
    );
  const begin = async (id: string, workerId?: string): Promise<ExecutionClaim> => {
    const job = (await claim(workerId))!;
    const begun = await db.transaction((q) => beginExecutionSteps(q, job, id, clock.now()));
    return { job, id, starts: begun!.starts };
  };
  const save = (held: ExecutionClaim, came: Parameters<typeof saveExecutionSteps>[2]) =>
    db.transaction((q) => saveExecutionSteps(q, held, came, clock.now()));
  const stop = (id: string) =>
    db.transaction((q) => cancelExecutionSteps(q, id, "Stopped.", clock.now()));
  const answer = (id: string, dispatchId: string, result: unknown) =>
    db.transaction((q) => answerExecutionSteps(q, id, dispatchId, { result }, clock.now()));
  const answerFailed = (id: string, dispatchId: string, failed: string) =>
    db.transaction((q) => answerExecutionSteps(q, id, dispatchId, { failed }, clock.now()));
  const retry = (id: string, input?: unknown) =>
    db.transaction((q) => retryExecutionSteps(q, id, "u", clock.now(), input));
  return {
    db,
    clock,
    start,
    read,
    jobs,
    claim,
    begin,
    save,
    pass,
    send,
    away,
    stop,
    answer,
    answerFailed,
    retry,
  };
}
