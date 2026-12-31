import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runDir, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutGate } from "../src/closeout";
import { JOB_KIND, systemClock, type Clock } from "../src/core";
import {
  answerExecutionSteps,
  applyRunnerCloseoutStepSteps,
  EXECUTION_ENDED_QUEUE,
  EXECUTION_QUEUE,
  getItemCandidate,
  getWorkItem,
  runnerAnswer,
  wakeWaitingJobSteps,
  workExecutionSteps,
  type Db,
  type Execution,
  type JobLoop,
  type RunnerExecutionResult,
} from "../src/db";
import { itemPathId, type OrchestratorOptions } from "../src/loop";
import {
  Refused,
  type RunnerAsk,
  type RunnerCommandResult,
  type SendExecution,
  workOnExecution,
} from "../src/executions";

type ReviewCommand = Extract<RunnerAsk["command"], { type: "review" }>;
type ChecksCommand = Extract<RunnerAsk["command"], { type: "checks" }>;

export type FakeRunner = (options: RunAgentOptions) => Promise<RunAgentResult>;

/* Why: One fake runner does the turns, the reviews and the checks, as a real one does. This tells them apart. */
export const checksOf = (options: RunAgentOptions) =>
  (options as { checksCommand?: ChecksCommand }).checksCommand;

/* Invariant: Runs the commands that Closeout asks for with the fake runner of a test. */
function closeoutRunner(options: {
  store: Db;
  jobs: Pick<JobLoop, "register" | "tick">;
  clock?: Clock;
  pawsRoot: string;
  agent(itemId: string): FakeRunner;
  launch: OrchestratorOptions["launch"];
}): { readCommand(at: RunnerExecutionResult): Promise<RunnerCommandResult> } {
  const { store, pawsRoot, clock = systemClock } = options;
  const results = new Map<string, RunnerCommandResult>();
  /* Why: How a review ends decides whether another number follows, so its answer comes as a runner's does. */
  async function review({ id, limitMs }: Execution, command: ReviewCommand, itemId: string) {
    const item = (await getWorkItem(store, itemId))!;
    const { prompt, reviewCommand, repository, runtimes } = command;
    const profile = command.profile as NonNullable<RunAgentOptions["profile"]>;
    const worktreePath = join(pawsRoot, "worktrees", itemPathId(item));
    const { command: program, ...launched } =
      options.launch?.({
        ...{ role: "reviewer", profile, purpose: "review", prompt },
        ...{ itemId: itemPathId(item), worktree: worktreePath },
      }) ?? {};
    let text = "";
    const result = await options
      .agent(itemId)({
        ...{ role: "reviewer", itemId: itemPathId(item), runId: `review-${id}`, prompt, pawsRoot },
        ...{ worktreePath, profile },
        ...(program ? { command: program } : {}),
        ...launched,
        ...(runtimes ? { runtimes: async () => ({ runtimes, notices: [] }) } : {}),
        ...{ checkpoint: false, readOnly: true, timeoutMs: limitMs },
        ...(reviewCommand ? { reviewCommand } : {}),
        mainSha: repository.mainSha ?? repository.baseSha,
        onEvent(event) {
          if (event.type !== "session_update") return;
          if (event.update.sessionUpdate !== "agent_message_chunk") return;
          if (event.update.content.type === "text") text += event.update.content.text ?? "";
        },
      })
      .catch((error: unknown) => ({
        errorMessage: error instanceof Error ? error.message : String(error),
      }));
    return {
      ...{ executionId: id, commandId: id, role: "reviewer", checkRunnerId: "runner" },
      ...{ timedOut: false, cancelled: false, authRequired: false, agentExited: true },
      ...(result as object),
      reviewText: text,
    } as RunnerCommandResult;
  }
  const kind = {
    async run(execution: Execution, signal: AbortSignal, send: SendExecution) {
      const { id, input } = execution;
      const { command } = input as RunnerAsk;
      if (command.type === "review") {
        const { itemId } = (await store.run((q) => workExecutionSteps(q, id)))!;
        const until = clock.now() + execution.limitMs;
        await store.transaction((q) => send(q, { dispatchId: id, until }));
        const result = await review(execution, command, itemId);
        results.set(id, result);
        const answer = runnerAnswer({ runId: id, generation: 1, commandId: id }, result);
        await store.transaction((q) => answerExecutionSteps(q, id, id, answer, clock.now()));
        return "away" as const;
      }
      if (command.type !== "checks") throw new Error(`Not a check: ${command.type}`);
      const { itemId } = (await store.run((q) => workExecutionSteps(q, id)))!;
      const item = (await getWorkItem(store, itemId))!;
      const head = command.repository.baseSha;
      const runId = `checks-command-${id}`;
      const worktreePath = join(runDir(pawsRoot, runId), "workspace");
      mkdirSync(worktreePath, { recursive: true });
      const { fromCi = [], carried = [], closeoutFocus, closeoutRoute, pullRequestDraft } = command;
      const run: RunAgentOptions & { checksCommand: ChecksCommand } = {
        ...{ role: "implementer", itemId: itemPathId(item), runId, prompt: "", worktreePath },
        ...{ pawsRoot, checkpoint: false, checksCommand: command, fromCi, carried, signal },
        ...(command.closeoutRulesFirst ? { closeoutRulesFirst: true } : {}),
        ...(closeoutFocus ? { closeoutFocus } : {}),
        ...(closeoutRoute ? { closeoutRoute } : {}),
        ...(pullRequestDraft ? { pullRequestDraft } : {}),
        mainSha: command.repository.mainSha ?? head,
        onEvent: () => undefined,
        closeoutProgress: {
          async record(step) {
            if (step.head !== head || step.type === "report") return;
            await store.transaction((q) =>
              applyRunnerCloseoutStepSteps(q, itemId, head, step, clock.now()),
            );
          },
        },
      };
      const result = await options
        .agent(itemId)(run)
        .catch((error: unknown) => {
          throw new Refused(error instanceof Error ? error.message : String(error));
        });
      const candidateSha = (await getItemCandidate(store, itemId))?.sha;
      results.set(id, {
        ...{ executionId: id, commandId: id, role: "implementer", checkRunnerId: "runner" },
        ...{ timedOut: false, cancelled: false, authRequired: false, agentExited: true },
        ...(result as object),
        ...(candidateSha ? { candidateSha } : {}),
      } as RunnerCommandResult);
      return { result: { runId, generation: 1, commandId: id } };
    },
  };
  /* Why: Without the recurring repair, the first tick of a test is still its first job. */
  options.jobs.register(EXECUTION_QUEUE, (job, { signal }) =>
    workOnExecution(store, clock, { runner: kind }, job, signal),
  );
  options.jobs.register(EXECUTION_ENDED_QUEUE, async ({ payload }) => {
    const { execution } = payload as { execution: string };
    await store.transaction((q) => wakeWaitingJobSteps(q, execution, clock.now()));
  });
  const tick = options.jobs.tick.bind(options.jobs);
  /* Why: One tick of a test is a job with all that it asks a runner for, so a test needs no ticks for the commands. */
  options.jobs.tick = async (queues) => {
    const job = await tick(queues);
    if (job !== null)
      while ((await tick([EXECUTION_QUEUE])) !== null) {
        await tick([EXECUTION_ENDED_QUEUE]);
        await tick([JOB_KIND.reverify]);
      }
    return job;
  };
  return {
    readCommand: async ({ commandId }) => results.get(commandId)!,
  };
}

/* Why: A test that fakes its runner fakes the commands of Closeout with it, unless it reads them itself. */
export function withCloseoutRunner<
  O extends Pick<
    OrchestratorOptions,
    "store" | "jobs" | "clock" | "pawsRoot" | "remoteExecution" | "launch"
  >,
>(options: O): O {
  const { store, jobs, clock, pawsRoot, launch, remoteExecution: remote } = options;
  if (!remote || !jobs || remote.readCommand) return options;
  const agent = (itemId: string) => remote.agentForItem(itemId);
  const { readCommand } = closeoutRunner({ store, jobs, clock, pawsRoot, agent, launch });
  return { ...options, remoteExecution: { ...remote, readCommand } };
}

/* Why: Closeout has no run of its own, so a test that wants to know how often it ran counts the verdicts. */
export function countedVerdicts() {
  let count = 0;
  const closeoutGate: OrchestratorOptions["closeoutGate"] = (options) => {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      async run(input) {
        const verdict = await gate.run(input);
        count += 1;
        return verdict;
      },
    };
  };
  return { closeoutGate, count: () => count };
}
