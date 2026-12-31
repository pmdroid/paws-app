import { FakeClock, systemClock } from "../src/core";
import {
  askWorkSteps,
  EXECUTION_QUEUE,
  executionSteps,
  JobLoop,
  recordItemCandidateSteps,
  type Db,
  type Execution,
  type TestNeed,
} from "../src/db";
import { createRunnerKind, registerExecutions, type RunnerAsk } from "../src/executions";
import { createCheckPlacement } from "../src/runner-backend";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerWork } from "../src/runner-work";

type ChecksCommand = Extract<RunnerAsk["command"], { type: "checks" }>;
export type SentChecks = { try(): Promise<Execution>; read(): Promise<Execution> };

/* Why: Sends the checks of a repository as Paws does, to the runners that a test has. */
export async function checksSender(input: {
  store: Db;
  work: () => Pick<RunnerWork, "assignSteps">;
  now: () => number;
}) {
  const { store, now } = input;
  /* Why: Only the queue is ahead, so a test sees the next try without waiting for it. */
  const queue = new FakeClock(now());
  const jobs = new JobLoop(store, queue);
  const placement = createRunnerPlacement({ store, now });
  const runner = createRunnerKind({
    ...{ store, now, work: async () => input.work() },
    repositoryChecks: {
      place: createCheckPlacement({ store, placement, now }),
      inputs: async () => ({}),
    },
  });
  const closing = new AbortController();
  await registerExecutions(store, jobs, { ...systemClock, now }, { runner }, closing.signal);
  let asks = 0;

  return async function askChecks(
    itemId: string,
    commit: { base: string; head: string },
    options: { command?: Partial<ChecksCommand>; need?: TestNeed } = {},
  ): Promise<SentChecks> {
    const { base, head } = commit;
    const ask: RunnerAsk = {
      room: { need: options.need ?? null },
      command: {
        ...{ type: "checks", rulecheckMode: "shadow", ...options.command },
        repository: { baseSha: head, ...(base === head ? {} : { mainSha: base }) },
      },
    };
    const key = `closeout:${itemId}:binding:${asks++}`;
    const id = await store.transaction(function* (q) {
      const candidate = { itemId, sha: head, branch: `paws/${itemId}`, recordedAt: now() };
      yield* recordItemCandidateSteps(q, candidate, { start: true });
      const work = { itemId, purpose: "check" as const, base, head, policyDigest: "p" };
      return yield* askWorkSteps(
        q,
        { ...work, key, input: ask, allowedBy: null, limitMs: 60 * 60_000 },
        now(),
      );
    });
    const read = async () => (await store.run((q) => executionSteps(q, id)))!;
    return {
      read,
      async try() {
        queue.advance(20_000);
        await jobs.tick([EXECUTION_QUEUE]);
        return read();
      },
    };
  };
}
