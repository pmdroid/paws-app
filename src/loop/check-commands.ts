import { CloseoutWaiting } from "../core";
import {
  askWorkSteps,
  dropFailedVerifyReceiptsSteps,
  dropWorkResultsSteps,
  emitJobReady,
  executionSteps,
  getItemCandidateSteps,
  getWorkItemSteps,
  isFailedAsk,
  isOpenExecution,
  recordItemCandidateSteps,
  WorkAskChanged,
  workAskedSteps,
  type Db,
  type Execution,
  type Q,
  type RunnerExecutionResult,
  type Steps,
} from "../db";
import type { RunnerAsk, RunnerCommandResult } from "../executions";
import type { RunnerCommand } from "../runner-protocol";
import { StageToolBlocked, toolFailure } from "./stage-tool";

type ChecksCommand = Pick<
  Extract<RunnerCommand, { type: "checks" }>,
  "rulecheckMode" | "tool" | "browser" | "runtimes"
>;

const failed = (command: ChecksCommand, { reason, reasonCode }: Execution) =>
  command.browser && reason ? new StageToolBlocked(reason) : toolFailure(reasonCode);

export type CheckCommands = {
  run(command: ChecksCommand, runnerId?: string): Promise<RunnerCommandResult>;
  /* Invariant: After this, the same check at the same commit asks the runner again. */
  drop(reason: string): Promise<void>;
};

export type AskOptions = {
  store: Db;
  now: () => number;
  assertCurrent(): Promise<void>;
  /* Why: Only a command that wasn't sent yet needs its commit where a runner can fetch it. */
  ready(): Promise<void>;
  read(at: RunnerExecutionResult): Promise<RunnerCommandResult>;
};

export type CheckedCommit = {
  itemId: string;
  branch: string;
  base: string;
  head: string;
  policyDigest: string;
};

/* Why: The command schema refuses a trailing slash, so a folder goes as its path. */
export const commandCheckout = (exclusions: readonly string[]) => ({
  checkoutExclusions: exclusions.map((entry) => entry.replace(/\/$/, "")),
});

/* Why: The tool has ten minutes. The rest is for the checkout with its history and for downloads. */
const LIMIT_MS = 30 * 60_000;

/* Why: The app's setup runs before the page check, each item up to twice, and can take longer than the tool. */
const setupMs = ({ browser }: ChecksCommand) =>
  (browser?.setup ?? []).reduce((total, { timeoutSeconds }) => total + timeoutSeconds * 2000, 0);

/* Invariant: Asking never waits: without an answer it throws `CloseoutWaiting`, and Closeout starts over when the
 * command ended. It then gets the saved answers from its start, so no command runs twice.
 */
export async function askRunner(
  options: AskOptions,
  { itemId, base, head, branch, policyDigest }: CheckedCommit,
  asks: {
    purpose?: "check" | "review";
    /* Invariant: `check` names what is checked and `binding` everything the answer rests on, such as the commit and the
     * policy. Another binding stops what an older one still runs.
     */
    check: string;
    binding: string;
    position: number | string;
    limitMs?: number;
    input(before: RunnerAsk | null): Promise<RunnerAsk>;
    /* Invariant: Whether a question that no runner has yet, or that failed, may be asked no more. */
    outdated?(before: RunnerAsk): Promise<boolean>;
    /* Invariant: What to ask after a failure, or null when that was the last try. The answer is the same each time. */
    again?(failed: Execution, ask: RunnerAsk): Promise<RunnerAsk | null>;
  },
): Promise<
  { result: RunnerCommandResult; ask: RunnerAsk; execution: Execution } | { failed: Execution }
> {
  const { store, now } = options;
  const { limitMs = LIMIT_MS, purpose = "check" } = asks;
  const keep = `${asks.check}:${asks.binding}:`;
  const key = `${keep}${asks.position}`;
  await options.assertCurrent();
  const last = await store.run((q) => workAskedSteps(q, itemId, key));
  const waits = last !== null && (last.state === "waiting" || isFailedAsk(last));
  const outdated = waits && ((await asks.outdated?.(last.input as RunnerAsk)) ?? false);
  const asked = outdated ? null : last;
  const failure = asked && isFailedAsk(asked) ? asked : null;
  const next = failure ? await asks.again?.(failure, failure.input as RunnerAsk) : null;
  if (failure && !next) return { failed: failure };
  if (!asked || next || asked.state === "waiting") await options.ready();
  const ask = next ?? (await asks.input(asked ? (asked.input as RunnerAsk) : null));
  const id = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, itemId, true);
    if (!item || item.cancelRequested) throw new Error("Obsolete verification run");
    // Invariant: Asking again never brings an older commit back over one that came since.
    const candidateNow = asked && (yield* getItemCandidateSteps(q, itemId));
    if (candidateNow && candidateNow.sha !== head)
      throw new Error("The candidate moved while its checks ran.");
    const at = now();
    if (outdated) yield* dropWorkResultsSteps(q, itemId, key, "This question changed.", at);
    if (!asked)
      yield* dropWorkResultsSteps(q, itemId, `${asks.check}:`, "This check changed.", at, keep);
    const candidate = { itemId, sha: head, branch, recordedAt: at };
    yield* recordItemCandidateSteps(q, candidate, { start: true });
    const work = { itemId, purpose, base, head, policyDigest };
    return yield* askWorkSteps(q, { ...work, key, input: ask, allowedBy: null, limitMs }, at);
  });
  emitJobReady(store);
  const execution = (await store.run((q) => executionSteps(q, id)))!;
  if (execution.state === "done") {
    const result = await options.read(execution.result as RunnerExecutionResult);
    return { ask, result, execution };
  }
  if (isOpenExecution(execution.state)) throw new CloseoutWaiting([id]);
  return { failed: execution };
}

const checkKey = (itemId: string, checkId: string) => `check:${itemId}:${checkId}`;

/* Why: A check that failed for a reason outside of the commit fails again when it reads its saved answers. So whoever
 * asks for another try gets new ones, also from the commands of the check.
 */
export function* askFailedChecksAgainSteps(q: Q, itemId: string, now: number): Steps<void> {
  for (const { binding, key } of yield* dropFailedVerifyReceiptsSteps(q, itemId)) {
    const { itemId: checkId } = JSON.parse(key) as { itemId: string };
    const answers = `${checkKey(itemId, checkId)}:${binding}:`;
    yield* dropWorkResultsSteps(q, itemId, answers, "A person asked for another try.", now);
  }
}

/* Invariant: Each command of a check is an execution of its own, named by the check and its place in the check. */
export function checkCommands(
  options: AskOptions & {
    /* Why: The list can change while the check waits, so the first ask keeps it. */
    runtimes?(): Promise<ChecksCommand["runtimes"]>;
  },
  check: CheckedCommit & {
    checkId: string;
    /* Invariant: Changes with everything the check's result rests on, such as the commit, the policy and its settings. */
    binding: string;
    checkoutExclusions: readonly string[];
  },
): CheckCommands {
  const { store, now } = options;
  const { itemId, base, head } = check;
  const asks = { check: checkKey(itemId, check.checkId), binding: check.binding };
  let position = 0;

  return {
    async run(command, runnerId) {
      const answer = await askRunner(options, check, {
        ...asks,
        position: position++,
        limitMs: LIMIT_MS + setupMs(command),
        async input(before) {
          const kept = before && (before.command as ChecksCommand);
          const runtimes = kept ? kept.runtimes : await options.runtimes?.();
          return {
            command: {
              type: "checks",
              closeoutRulesFirst: true,
              ...command,
              ...(runtimes?.length ? { runtimes } : {}),
              repository: {
                baseSha: head,
                ...commandCheckout(check.checkoutExclusions),
                ...(base === head ? {} : { mainSha: base }),
              },
            },
            ...(runnerId ? { runnerId } : {}),
          };
        },
      }).catch((error: unknown) => {
        throw error instanceof WorkAskChanged ? new StageToolBlocked(error.message) : error;
      });
      if ("failed" in answer) throw failed(command, answer.failed);
      return answer.result;
    },
    async drop(reason) {
      if (position === 0) return;
      const mine = `${asks.check}:${asks.binding}:`;
      await store.transaction((q) => dropWorkResultsSteps(q, itemId, mine, reason, now()));
      emitJobReady(store);
    },
  };
}
