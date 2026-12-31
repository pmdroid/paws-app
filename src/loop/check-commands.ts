import { setTimeout as delay } from "node:timers/promises";
import {
  askWorkSteps,
  dropWorkResultsSteps,
  emitJobReady,
  executionSteps,
  getWorkItemSteps,
  isOpenExecution,
  recordItemCandidateSteps,
  workAnsweredSteps,
  WorkAskChanged,
  type Db,
  type RunnerExecutionResult,
} from "../db";
import type { RunnerAsk, RunnerCommandResult } from "../executions";
import type { RunnerCommand } from "../runner-protocol";
import { StageToolBlocked, toolFailure } from "./stage-tool";

type ChecksCommand = Pick<
  Extract<RunnerCommand, { type: "checks" }>,
  "rulecheckMode" | "tool" | "browser" | "runtimes"
>;

export type CheckCommands = {
  run(command: ChecksCommand, runnerId?: string): Promise<RunnerCommandResult>;
  /* Invariant: After this, the same check at the same commit asks the runner again. */
  drop(reason: string): Promise<void>;
};

type Check = {
  itemId: string;
  branch: string;
  checkId: string;
  /* Invariant: Changes with everything the check's result rests on, such as the commit, the policy and its settings. */
  binding: string;
  base: string;
  head: string;
  policyDigest: string;
  checkoutExclusions: readonly string[];
};

const POLL_MS = 1_000;
/* Why: The tool has ten minutes. The rest is for the checkout with its history and for downloads. */
const LIMIT_MS = 30 * 60_000;

/* Invariant: Each command of a check is an execution of its own, named by the check and its place in the check. A check
 * that runs again asks from its start and gets the saved results, so a restart never runs a command twice.
 */
export function checkCommands(
  options: {
    store: Db;
    now: () => number;
    signal?: AbortSignal;
    assertCurrent(): Promise<void>;
    /* Why: Only a command that isn't there yet needs a runner that is online. */
    ready(): Promise<void>;
    read(at: RunnerExecutionResult): Promise<RunnerCommandResult>;
    pollMs?: number;
  },
  check: Check,
): CheckCommands {
  const { store, now, signal, assertCurrent } = options;
  const { itemId, base, head, policyDigest } = check;
  const prefix = `check:${itemId}:${check.checkId}:${check.binding}:`;
  let position = 0;

  async function ask(key: string, input: RunnerAsk): Promise<string> {
    const id = await store.transaction(function* (q) {
      const item = yield* getWorkItemSteps(q, itemId, true);
      if (!item || item.cancelRequested) throw new Error("Obsolete verification run");
      const at = now();
      const candidate = { itemId, sha: head, branch: check.branch, recordedAt: at };
      yield* recordItemCandidateSteps(q, candidate, { start: true });
      const work = { itemId, purpose: "check" as const, base, head, policyDigest };
      return yield* askWorkSteps(
        q,
        { ...work, key, input, allowedBy: null, limitMs: LIMIT_MS },
        at,
      );
    });
    emitJobReady(store);
    return id;
  }

  return {
    async run(command, runnerId) {
      const key = `${prefix}${position++}`;
      const input: RunnerAsk = {
        command: {
          type: "checks",
          closeoutRulesFirst: true,
          ...command,
          repository: {
            baseSha: head,
            checkoutExclusions: [...check.checkoutExclusions],
            ...(base === head ? {} : { mainSha: base }),
          },
        },
        ...(runnerId ? { runnerId } : {}),
      };
      await assertCurrent();
      if (!(await store.run((q) => workAnsweredSteps(q, itemId, key)))) await options.ready();
      const id = await ask(key, input).catch((error: unknown) => {
        throw error instanceof WorkAskChanged ? new StageToolBlocked(error.message) : error;
      });
      for (;;) {
        signal?.throwIfAborted();
        await assertCurrent();
        const execution = (await store.run((q) => executionSteps(q, id)))!;
        if (execution.state === "done")
          return await options.read(execution.result as RunnerExecutionResult);
        if (!isOpenExecution(execution.state)) throw toolFailure(execution.reason ?? "");
        await delay(options.pollMs ?? POLL_MS, undefined, { signal });
      }
    },
    async drop(reason) {
      if (position === 0) return;
      await store.transaction((q) => dropWorkResultsSteps(q, itemId, prefix, reason, now()));
      emitJobReady(store);
    },
  };
}
