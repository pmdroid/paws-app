import { checkpointRef, isLocalRepository } from "../core";
import {
  answerExecutionSteps,
  emitJobReady,
  lockRunExecutionSteps,
  runExecutionSteps,
  runHoldsItemSteps,
  endLostRunnerWorkSteps,
  getRunSteps,
  getWorkItemSteps,
  itemRunPublicationsSteps,
  retryLeasedJobSteps,
  runBundleSteps,
  runnerCommandEnvelopeSteps,
  runnerResultForCommandSteps,
  runnerWorkAssignmentSteps,
  savesFinalCheckpointSteps,
  updateRunBundleSteps,
  wakeRunWatches,
  type Db,
  type Job,
  type JobContext,
  type Q,
  type RunBundleRow,
  type Steps,
} from "../db";
import { BranchMovedError } from "../git";
import { journal, journalCaught } from "../journal";
import {
  answerForFailure,
  checkRebase,
  checkRunHistory,
  PublicationRefusedError,
  type PublicationCheck,
  type PublishBundlePayload,
  type StoredBundlePublication,
} from "../runner-bundles";
import {
  RunnerResultSchema,
  RunnerCommandSchema,
  type RunPublication,
  savedRunnerCommand,
} from "../runner-protocol";
import { currentRepositoryCommandSteps } from "../runner-repository-commands";
import { recordRunnerResultSteps, type SettleTurnSteps } from "../runner-results";

export type RunScope = (q: Q, runId: string, workspaceId: string) => Steps<unknown>;
export type PublishReceipt = (
  receipt: RunBundleRow,
  publication: Pick<StoredBundlePublication, "repository" | "ref" | "allowed" | "beforePush">,
) => Promise<void>;

type RunReceipt = RunBundleRow & { runId: string; generation: number };
type Target = Pick<StoredBundlePublication, "repository" | "ref" | "allowed"> & {
  check: PublicationCheck;
  // Why: A rebase that is handed over again finds the branch where the first hand-over put it.
  handedOver: readonly string[];
};
type Current<T> = T | { stale: string };

const isRun = (receipt: RunBundleRow): receipt is RunReceipt =>
  receipt.runId !== null && receipt.generation !== null;
const notCurrent = { stale: "the run is no longer current" };

function* currentRunSteps(q: Q, receipt: RunReceipt, scope: RunScope, at: number) {
  const item = yield* getWorkItemSteps(q, receipt.itemId);
  const run = yield* getRunSteps(q, receipt.runId);
  const work = yield* runnerWorkAssignmentSteps(q, receipt.runId);
  if (
    !item?.branchName ||
    !(yield* runHoldsItemSteps(q, item, receipt.runId, work?.executionId ?? null)) ||
    work?.generation !== receipt.generation ||
    work.commandId !== receipt.commandId ||
    work.workspaceId !== receipt.workspaceId
  )
    return null;
  const ended = item.state === "cancelled" || item.cancelRequested || run?.status !== "active";
  if (
    ended &&
    !(
      receipt.kind === "checkpoint" &&
      (yield* savesFinalCheckpointSteps(q, item, receipt.runId, at))
    )
  )
    return null;
  const envelope = yield* runnerCommandEnvelopeSteps(q, receipt.commandId);
  if (envelope === null) return null;
  const command = RunnerCommandSchema.parse(savedRunnerCommand(envelope));
  if (command.type !== "run") return null;
  yield* scope(q, receipt.runId, work.workspaceId);
  const startedAt = item.checkpoint?.baseSha;
  return { branch: item.branchName, command, runnerId: work.runnerId, startedAt };
}

function* runTargetSteps(
  q: Q,
  receipt: RunReceipt,
  head: string,
  scope: RunScope,
  at: number,
): Steps<Current<Target>> {
  const current = yield* currentRunSteps(q, receipt, scope, at);
  if (current === null) return notCurrent;
  const { command, branch, startedAt } = current;
  const { id: repository, baseSha, mainSha } = command.repository;
  if (receipt.repository !== repository)
    return { stale: "the bundle belongs to another repository" };
  const hidden = receipt.kind === "checkpoint";
  const ref = hidden ? checkpointRef(branch) : branch;
  const kinds = hidden ? (["checkpoint"] as const) : (["candidate", "failed_run"] as const);
  const stored = yield* itemRunPublicationsSteps(q, receipt.itemId, kinds);
  const answers = stored.filter((row) => row.runId === receipt.runId);
  const later = answers.slice(answers.findIndex((row) => row.id === receipt.id) + 1);
  if (hidden && later.some(({ publication: answer }) => answer?.state === "published"))
    return { stale: "a newer checkpoint is saved" };
  const published = answers.flatMap(({ publication: answer }) =>
    answer?.state === "published" ? [answer.head] : [],
  );
  // Why: Another run of the item can have left a checkpoint.
  const saved = hidden ? stored.flatMap(({ candidateSha }) => candidateSha ?? []) : [];
  const own = [baseSha, ...published, ...saved];
  const last = answers.findLast(({ publication: answer }) => answer?.state === "moved");
  const moved = last?.publication?.state === "moved" ? last.publication.head : null;
  return {
    ...{ repository, ref, handedOver: [] },
    allowed: { absent: true, heads: moved ? [...own, moved] : own },
    async check(candidate) {
      if (receipt.baseSha !== baseSha)
        throw new PublicationRefusedError(
          "unrelated_history",
          "The bundle starts from another commit than Paws gave the run",
        );
      const { tip, git } = candidate;
      const foreign = tip !== null && !own.includes(tip) ? tip : null;
      if (foreign !== null)
        await git(["merge-base", "--is-ancestor", foreign, head]).catch((error: unknown) => {
          journalCaught(error, "publish-bundle.runTarget.check", receipt.itemId);
          throw new BranchMovedError(ref, foreign);
        });
      await checkRunHistory(candidate, {
        head,
        bases: [baseSha, ...(mainSha ? [mainSha] : []), ...(foreign ? [foreign] : [])],
        policy: command.commitPolicy,
        privateFiles: (command.inputFiles ?? []).map((file) => file.path),
      });
      // Security: The rules for a folder's work come from this commit, so no run may leave it.
      if (isLocalRepository(repository) && startedAt)
        await git(["merge-base", "--is-ancestor", startedAt, head]).catch((cause: unknown) => {
          const message = `The commits don't build on ${startedAt.slice(0, 7)}, the commit that this work started from`;
          throw new PublicationRefusedError("unrelated_history", message, { cause });
        });
    },
  };
}

function* rebaseTargetSteps(
  q: Q,
  receipt: RunBundleRow,
  rebased: string,
  at: number,
): Steps<Current<Target>> {
  const current = yield* currentRepositoryCommandSteps(q, receipt.commandId, at);
  const item = yield* getWorkItemSteps(q, receipt.itemId);
  if (
    current?.command.itemId !== receipt.itemId ||
    current.command.workspaceId !== receipt.workspaceId ||
    item?.state === "cancelled" ||
    item?.cancelRequested
  )
    return { stale: "the rebase is no longer current" };
  const { repository, branch, head, main, bot } = current.command;
  if (receipt.repository !== repository)
    return { stale: "the bundle belongs to another repository" };
  const others = yield* itemRunPublicationsSteps(q, receipt.itemId, ["rebase"]);
  return {
    ...{ repository, ref: branch, allowed: { absent: false, heads: [head] } },
    handedOver: others.flatMap((other) =>
      other.commandId === receipt.commandId ? (other.candidateSha ?? []) : [],
    ),
    async check(candidate) {
      if (receipt.baseSha !== main)
        throw new PublicationRefusedError(
          "unrelated_history",
          "The rebase starts from another main than Paws gave it",
        );
      await checkRebase(candidate, { rebased, head, main, bot });
    },
  };
}

/* Why: The one job that brings a runner's commits to the host. The repository, the branch and the
 * allowed positions come from what Paws stored, and the receipt keeps the answer. A runner that
 * still works reads it there and reports its own result. For lost work the job does both.
 */
export function publishBundleHandler(
  store: Db,
  publish: PublishReceipt,
  scope: RunScope,
  now: () => number = Date.now,
  settleTurnSteps?: SettleTurnSteps,
) {
  return async (job: Job, context: JobContext): Promise<void> => {
    const { receiptId } = (job.payload ?? {}) as Partial<PublishBundlePayload>;
    if (typeof receiptId !== "string") return;
    const receipt = await store.run((q) => runBundleSteps(q, { id: receiptId }));
    const head = receipt?.status === "ready" ? receipt.candidateSha : null;
    if (!receipt || !head) return;
    const candidate =
      receipt.kind === "candidate" && isRun(receipt) && receipt.outcome !== null ? receipt : null;
    if (receipt.kind === "candidate" && candidate === null) return;
    const source = receipt.runId === null ? "" : ` run=${receipt.runId}`;
    const label = `publish ${receipt.kind} command=${receipt.commandId}${source}`;
    const recorded = (q: Q, { runId, generation, commandId }: RunReceipt) =>
      runnerResultForCommandSteps(q, { runId, generation }, commandId);
    if (candidate && (await store.run((q) => recorded(q, candidate))) !== null) return;
    const before = receipt.publication?.state ?? "waiting";
    if (before !== "waiting" && !(before === "published" && candidate)) return;

    // Invariant: Holds the work's row, so a loss is marked before this answer or sees it.
    const lostSteps = function* (q: Q) {
      if (candidate) yield* lockRunExecutionSteps(q, candidate.runId);
      const work = candidate && (yield* runnerWorkAssignmentSteps(q, candidate.runId, true));
      return work?.generation === candidate?.generation && work?.lostAt != null;
    };
    const settle = async (publication: RunPublication, why: string) => {
      const saved = await store.transaction(function* (q) {
        const lost = yield* lostSteps(q);
        if (!(yield* context.isCurrentSteps(q))) return false;
        yield* updateRunBundleSteps(q, receipt.id, { publication });
        if (candidate === null || !lost || (yield* recorded(q, candidate)) !== null) return true;
        const { runId, generation, commandId } = candidate;
        yield* endLostRunnerWorkSteps(q, runId, generation, now(), false, why);
        const executionId = yield* runExecutionSteps(q, runId);
        if (executionId)
          yield* answerExecutionSteps(q, executionId, commandId, { failed: why }, now());
        return true;
      });
      if (candidate) wakeRunWatches(store, candidate.runId);
      journal(`${label} ${why}${saved ? "" : "; the job claim changed"}`);
    };
    const succeed = async (published: string, ref: string) => {
      const publication: RunPublication = { state: "published", head: published };
      const saved = await store.transaction(function* (q) {
        const lost = yield* lostSteps(q);
        if (!(yield* context.isCurrentSteps(q))) return null;
        yield* updateRunBundleSteps(q, receipt.id, { publication });
        if (candidate === null || !lost) return { woke: false, note: "" };
        const note = " but recorded nothing: the run changed";
        const still = yield* currentRunSteps(q, candidate, scope, now());
        if (still === null || (yield* recorded(q, candidate)) !== null)
          return { woke: false, note };
        const outcome = candidate.outcome as object;
        const result = RunnerResultSchema.parse({ ...outcome, candidateSha: published });
        const { runId, generation } = candidate;
        const { runnerId, command } = still;
        const input = { runId, generation, runnerId, command, settleTurnSteps };
        const payload = JSON.stringify(result);
        return {
          ...(yield* recordRunnerResultSteps(q, { ...input, result, payload, at: now() })),
          note: "",
        };
      });
      if (saved?.woke) emitJobReady(store);
      if (candidate) wakeRunWatches(store, candidate.runId);
      journal(`${label} published ${published} to ${ref}${saved?.note ?? "; the claim changed"}`);
    };

    const targetSteps = (q: Q) =>
      isRun(receipt)
        ? runTargetSteps(q, receipt, head, scope, now())
        : rebaseTargetSteps(q, receipt, head, now());
    const target = await store.run(targetSteps);
    if ("stale" in target) {
      if (before === "published") return succeed(head, "the branch earlier");
      const message = `Not published: ${target.stale}`;
      const answer = { state: "refused", reason: "no_longer_current", message } as const;
      return settle(answer, `skipped: ${target.stale}`);
    }
    if (before === "published") return succeed(head, target.ref);
    const { repository, ref, allowed, check, handedOver } = target;
    // Why: Not knowing whether the run is current says nothing about its commits.
    let unknown: { error: unknown } | null = null;
    const beforePush: PublicationCheck = async (unpacked) => {
      await check(unpacked);
      context.signal.throwIfAborted();
      const still = await store
        .run(function* (q) {
          if (!(yield* context.isCurrentSteps(q))) return { stale: "the job claim changed" };
          return yield* targetSteps(q);
        })
        .catch((error: unknown) => {
          unknown = { error };
          throw error;
        });
      if ("stale" in still)
        throw new PublicationRefusedError("no_longer_current", `Not published: ${still.stale}`);
    };
    try {
      await publish(receipt, { repository, ref, allowed, beforePush });
    } catch (error) {
      if (unknown !== null || context.signal.aborted) throw error;
      if (error instanceof BranchMovedError && error.tip && handedOver.includes(error.tip))
        return succeed(error.tip, ref);
      const answer = answerForFailure(error, job.attempts);
      if ("state" in answer)
        return settle(
          answer,
          `did not publish ${ref}: ${answer.state === "refused" ? `${answer.reason}: ${answer.message}` : (error as Error).message}`,
        );
      journalCaught(error, "publish-bundle.publish", receipt.itemId, `retry in ${answer.retryMs}`);
      const attempts = answer.counted ? job.attempts : job.attempts - 1;
      await store.run((q) => retryLeasedJobSteps(q, job, now() + answer.retryMs, error, attempts));
      return;
    }
    await succeed(head, ref);
  };
}
