import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  type Db,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { askSteps, cancelQuestionSteps, findOpenQuestion, getQuestion } from "../src/questions";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { startTestWork, testIssue } from "./start-work";

const NOW = 1_700_000_000_000;
const ends: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

/* Why: Something else ends the first question after Paws checked it and before Paws saves the answer. */
function between(db: Db, step: () => Promise<unknown>): Db {
  let done = false;
  return new Proxy(db, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name !== "transaction") return value.bind(target);
      return async (...args: unknown[]) => {
        if (!done) {
          done = true;
          await step();
        }
        return (value as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

test.each(["agent", "link"] as const)(
  "an answer to a question that just ended never answers the %s question after it",
  async (kind) => {
    const { db, close } = await tempStore();
    ends.push(() => close());
    const item = await startTestWork(db, testIssue("PAS-1003", { title: "Policy" }));
    await beginImplementRun(db, item.id, NOW - 10);
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const asker = { itemId: item.id, sessionId: item.sessionId!, runId: null };
    const ask = (body: string, now: number) =>
      db.transaction((q) => askSteps(q, asker, "agent", body, { options: ["Yes", "No"], now }));
    const first = (await ask("Retry on a new machine?", NOW)).question;
    const second = (await ask("Delete the old table?", NOW + 1)).question;
    await seed(db, (q) =>
      q.orm.update(q.t.question).set({ kind }).where(eq(q.t.question.id, second.id)),
    );
    const clock = new FakeClock(NOW + 1_000);
    const store = between(db, () =>
      db.transaction((q) => cancelQuestionSteps(q, first.id, clock.now())),
    );
    const orchestrator = attachOrchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: "/tmp/paws-late-answer",
      clock,
    });
    const outcome = await orchestrator.answerFromPaws({
      questionId: first.id,
      answer: "Yes",
      answeredBy: "paws:user-1",
    });
    expect((await getQuestion(db, first.id))?.cancelledAt).not.toBeNull();
    expect(await getQuestion(db, second.id)).toMatchObject({ status: "open", answer: null });
    expect((await findOpenQuestion(db, item.sessionId!))?.id).toBe(second.id);
    expect(outcome).toBe("rejected");
  },
);
