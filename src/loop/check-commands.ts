import { CloseoutWaiting } from "../core";
import {
  askWorkSteps,
  dropWorkResultsSteps,
  emitJobReady,
  executionSteps,
  getWorkItemSteps,
  isOpenExecution,
  recordItemCandidateSteps,
  workAskedSteps,
  WorkAskChanged,
  type Db,
  type Execution,
  type RunnerExecutionResult,
} from "../db";
import type { RunnerAsk, RunnerCommandResult } from "../executions";
import type { RunnerCommand } from "../runner-protocol";
import { StageToolBlocked, toolFailure } from "./stage-tool";

type ChecksCommand = Pick<
  Extract<RunnerCommand, { type: "checks" }>,
  "rulecheckMode" | "tool" | "browser" | "runtimes"
>;

const failed = (command: ChecksCommand, { reason }: Execution) =>
  command.browser && reason ? new StageToolBlocked(reason) : toolFailure(reason ?? "");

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

/* Why: The tool has ten minutes. The rest is for the checkout with its history and for downloads. */
const LIMIT_MS = 30 * 60_000;

/* Invariant: Each command of a check is an execution of its own, named by the check and its place in the check. Asking
 * never waits: without a result it throws `CloseoutWaiting`, and the check starts over when the command ended. It then
 * gets the saved results from its start, so no command runs twice.
 */
export function checkCommands(
  options: {
    store: Db;
    now: () => number;
    assertCurrent(): Promise<void>;
    /* Why: Only a command that wasn't sent yet needs a runner that is online. */
    ready(): Promise<void>;
    read(at: RunnerExecutionResult): Promise<RunnerCommandResult>;
    /* Why: The list can change while the check waits, so the first ask keeps it. */
    runtimes?(): Promise<ChecksCommand["runtimes"]>;
  },
  check: Check,
): CheckCommands {
  const { store, now, assertCurrent } = options;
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
      await assertCurrent();
      const asked = await store.run((q) => workAskedSteps(q, itemId, key));
      if (asked?.state === "failed") throw failed(command, asked);
      if (!asked || asked.state === "waiting") await options.ready();
      const before = asked && (asked.input as { command: ChecksCommand }).command;
      const runtimes = before ? before.runtimes : await options.runtimes?.();
      const input: RunnerAsk = {
        command: {
          type: "checks",
          closeoutRulesFirst: true,
          ...command,
          ...(runtimes?.length ? { runtimes } : {}),
          repository: {
            baseSha: head,
            checkoutExclusions: [...check.checkoutExclusions],
            ...(base === head ? {} : { mainSha: base }),
          },
        },
        ...(runnerId ? { runnerId } : {}),
      };
      const id = await ask(key, input).catch((error: unknown) => {
        throw error instanceof WorkAskChanged ? new StageToolBlocked(error.message) : error;
      });
      const execution = (await store.run((q) => executionSteps(q, id)))!;
      if (execution.state === "done")
        return await options.read(execution.result as RunnerExecutionResult);
      if (isOpenExecution(execution.state)) throw new CloseoutWaiting([id]);
      throw failed(command, execution);
    },
    async drop(reason) {
      if (position === 0) return;
      await store.transaction((q) => dropWorkResultsSteps(q, itemId, prefix, reason, now()));
      emitJobReady(store);
    },
  };
}
