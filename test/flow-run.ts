import { eq } from "drizzle-orm";
import { stepsAt, type Clock } from "../src/core";
import {
  addWorkflowRunSteps,
  askDeliverySteps,
  newestFlowSteps,
  PULL_EXECUTION,
  recordItemPullRequestSteps,
  settleExecutionSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import type { Definition, Kit } from "../src/workflows/definition";
import { readDefinition } from "../src/workflows/files";
import { ownParts } from "../src/workflows/own-steps";
import { advanceSteps, decide, personSteps } from "../src/workflows/runner";
import { flowFile } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";

const never = async () => Promise.reject(new Error("Nothing runs here."));
const own = ownParts({ save: never, start: never });
const kit = {
  triggers: new Map(Object.entries(own.triggers).map(([id, part]) => [`paws/${id}`, part])),
  steps: new Map(Object.entries(own.steps).map(([id, part]) => [`paws/${id}`, part])),
} as unknown as Kit;
export const WHOLE = flowFile("ask-after").replace(/ {2}after:.*\n/, "");
/* Invariant: The flow with only the question before the merge, and the one with only the question before the pull request. */
export const BEFORE_MERGE = WHOLE.replace(/ {2}ok:\n(?: {4}.*\n)+/, "").replace(
  " when: ok.go,",
  "",
);
export const BEFORE_PULL = WHOLE.replace(/ {2}land:\n(?: {4}.*\n)+/, "").replace(
  " when: land.go,",
  "",
);

/* Invariant: Gives accepted work that waits for its pull request a flow, as if its issue had come with it, in place of the run it has. */
export async function withFlow(
  { db, clock }: { db: Db; clock: Pick<Clock, "now"> },
  id: string,
  text: string,
) {
  const now = () => clock.now();
  const by = "fake-starter";
  const definition = readDefinition(kit, text, "ask-after");
  const { workspaceId } = (await db.run((q) => workStartSteps(q, id)))!;
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceMember)
      .values({
        ...{ workspaceId, userId: by, role: "admin" },
        ...{ source: "linear", active: 1, checkedAt: 1 },
      })
      .onConflictDoNothing(),
  );
  const run = await db.transaction(function* (q) {
    yield* q.exec(q.orm.delete(q.t.workflowRun).where(eq(q.t.workflowRun.itemId, id)));
    const at = {
      workspaceId,
      workflow: "ask-after",
      team: null,
      subject: `paws:${id}`,
      version: 1,
    };
    const given = { trigger: "paws/issue", commit: null, itemId: id, why: "label", content: id };
    const input = { title: id, text: id, repository: "acme/app" };
    const steps = Object.keys(definition.steps).map((name) => [name, { state: "open" as const }]);
    const accepted = stepsAt({ state: "merge_queue", step: "pull_request" }, false)!;
    const begun = {
      ...Object.fromEntries(steps),
      implement: { state: accepted.implement, by },
      closeout: { state: accepted.closeout },
    };
    return (yield* addWorkflowRunSteps(q, { ...at, ...given, definition, input }, begun, now()))!;
  });
  const context = () => ({ kit, now: now() });
  const read = () => db.run((q) => newestFlowSteps<Definition>(q, id));
  const settle = () => db.transaction((q) => advanceSteps(q, context(), run.id));
  return {
    settle,
    async states(): Promise<Record<string, string>> {
      await settle();
      const { steps } = (await read())!;
      return Object.fromEntries(Object.entries(steps).map(([name, { state }]) => [name, state]));
    },
    async answer(step: string, choice: string) {
      const seen = (await read())!;
      const show = definition.steps[step]!.takes.show as string;
      const value = seen.steps[show]!.gives;
      const who = { workspaceId, runId: run.id, by, seen: seen.revision };
      return db.transaction((q) =>
        personSteps(q, context(), who, decide(context(), step, by, { choice, value })),
      );
    },
    /* Why: The harness hands out a pull request that is open already, so this is only the record of it. */
    publish: (head: string) =>
      db.transaction(function* (q) {
        const input = { itemId: id, repository: "acme/app", branch: `paws/${id}`, head };
        const call = yield* askDeliverySteps(q, PULL_EXECUTION, input, now());
        yield* settleExecutionSteps(q, call, { outcome: "published", number: 1 }, now());
        yield* recordItemPullRequestSteps(q, {
          ...{ itemId: id, pullNumber: 1, pullUrl: "https://github.com/acme/app/pull/1" },
          ...{ openedAt: now(), published: { head, line: "" } },
        });
      }),
  };
}
