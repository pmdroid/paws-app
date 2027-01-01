import { asc, eq } from "drizzle-orm";
import type { Db } from "../../src/db";

/* Why: What Paws itself recorded about one issue's work, for the facts below. */
export function pawsRecords(db: Db, itemId: string) {
  return db.run(function* (q) {
    const { workItem, workItemEvent, run, closeoutProgress, closeoutStep } = q.t;
    const { itemPullRequest, issueVm, question } = q.t;
    const item = yield* q.one(q.orm.select().from(workItem).where(eq(workItem.id, itemId)));
    const states = yield* q.all(
      q.orm
        .select({ kind: workItemEvent.kind, to: workItemEvent.toState })
        .from(workItemEvent)
        .where(eq(workItemEvent.itemId, itemId))
        .orderBy(asc(workItemEvent.version)),
    );
    const runs = yield* q.all(
      q.orm.select({ kind: run.kind, status: run.status }).from(run).where(eq(run.itemId, itemId)),
    );
    const checks = yield* q.all(
      q.orm
        .select({
          ...{ id: closeoutStep.stepId, state: closeoutStep.state },
          ...{ attempt: closeoutStep.attempt, head: closeoutProgress.head },
        })
        .from(closeoutStep)
        .innerJoin(closeoutProgress, eq(closeoutProgress.id, closeoutStep.progressId))
        .where(eq(closeoutProgress.itemId, itemId)),
    );
    const pull = yield* q.one(
      q.orm.select().from(itemPullRequest).where(eq(itemPullRequest.itemId, itemId)),
    );
    const vms = yield* q.all(q.orm.select().from(issueVm).where(eq(issueVm.itemId, itemId)));
    const asked = yield* q.all(
      q.orm.select({ body: question.body }).from(question).where(eq(question.itemId, itemId)),
    );
    const questions = asked.map(({ body }) => body);
    return { item, states, runs, checks, pull, vms, questions };
  });
}

type PawsRecords = Awaited<ReturnType<typeof pawsRecords>>;

/* Why: A run can reach its merge after a second try that nobody notices. Each of these says what a
 * run without one looks like. None names a state, so a renamed state changes nothing here.
 */
export function pawsFacts({ item, states, runs, checks, pull, vms }: PawsRecords) {
  const turns = runs.filter(({ kind }) => kind === "implement");
  const repeated = states.filter(({ to }, at) => states.findIndex((one) => one.to === to) !== at);
  const fact = (name: string, holds: boolean, seen: unknown) => ({ name, holds, seen });
  return [
    fact("Paws used one VM", vms.length === 1, vms.length),
    fact("The agent worked one turn", turns.length === 1 && item?.turnCount === 1, runs),
    fact(
      "Every check passed the first time",
      checks.length > 0 &&
        new Set(checks.map(({ id }) => id)).size === checks.length &&
        checks.every(({ state, attempt }) => state === "passed" && attempt === 1),
      checks,
    ),
    fact(
      "The pull request holds the commit that Paws accepted",
      !!pull?.publishedHead && pull.publishedHead === item?.acceptedHead,
      { published: pull?.publishedHead, accepted: item?.acceptedHead },
    ),
    fact(
      "Nothing went back or started again",
      item?.recoveryAttempts === 0 &&
        repeated.length === 0 &&
        states.every(({ kind }) => kind === "transition"),
      states,
    ),
  ];
}
