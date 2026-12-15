import {
  assertDescendsFromAny,
  candidateBases,
  commitAttributionCheck,
  commitCoauthorTrailers,
} from "../core";
import {
  emitJobReady,
  endLostRunnerWorkSteps,
  getRunSteps,
  getWorkItemSteps,
  PUBLICATION_RECOVERY_JOB,
  runBundleSteps,
  runnerCommandEnvelopeSteps,
  runnerResultForCommandSteps,
  runnerWorkAssignmentSteps,
  wakeRunWatches,
  type Db,
  type Job,
  type JobContext,
  type Q,
  type RunBundleRow,
  type Steps,
} from "../db";
import { BranchMovedError } from "../github";
import { journal } from "../journal";
import { RunnerCommandSchema, RunnerResultSchema, type RunnerCommand } from "../runner-protocol";
import { recordRunnerResultSteps } from "../runner-results";

export { PUBLICATION_RECOVERY_JOB };
export type RunScope = (q: Q, runId: string, workspaceId: string) => Steps<unknown>;
export type CandidateHistory = { git: (args: string[]) => Promise<string> };

export type PublishReceipt = (
  receipt: RunBundleRow,
  publication: {
    ref: string;
    expected: string | null;
    beforePush: (history: CandidateHistory) => Promise<void>;
  },
) => Promise<void>;

class PublicationRefused extends Error {}

function* currentSteps(q: Q, receipt: RunBundleRow, scope: RunScope) {
  const item = yield* getWorkItemSteps(q, receipt.itemId);
  const run = yield* getRunSteps(q, receipt.runId);
  const work = yield* runnerWorkAssignmentSteps(q, receipt.runId);
  if (
    !item ||
    item.state === "cancelled" ||
    item.cancelRequested ||
    item.currentRunId !== receipt.runId ||
    run?.status !== "active" ||
    work?.generation !== receipt.generation ||
    work.commandId !== receipt.commandId ||
    work.workspaceId !== receipt.workspaceId
  )
    return null;
  const envelope = yield* runnerCommandEnvelopeSteps(q, receipt.commandId);
  if (envelope === null) return null;
  const { payload } = JSON.parse(envelope) as { payload: string };
  const command = RunnerCommandSchema.parse(
    JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
  );
  if (command.type !== "run" || command.repository.baseSha !== receipt.baseSha) return null;
  yield* scope(q, receipt.runId, work.workspaceId);
  return { branch: item.branchName, command, runnerId: work.runnerId };
}

async function checkHistory(
  command: Extract<RunnerCommand, { type: "run" }>,
  head: string,
  { git }: CandidateHistory,
) {
  const known = await candidateBases(git, command.repository.baseSha);
  if (command.repository.mainSha) known.push(command.repository.mainSha);
  const present = (sha: string) =>
    git(["cat-file", "-e", `${sha}^{commit}`]).then(
      () => sha,
      () => null,
    );
  const bases = (await Promise.all(known.map(present))).filter((sha) => sha !== null);
  await assertDescendsFromAny(git, bases, head);
  const excluded = bases.filter((base) => base !== head).map((base) => `^${base}`);
  const revList = ["--no-replace-objects", "rev-list", head, ...excluded];
  const commits = (await git(revList)).split("\n").filter(Boolean);
  if (command.commitPolicy) {
    const check = commitAttributionCheck(command.commitPolicy);
    for (const commit of commits) {
      const show = (format: string) =>
        git(["--no-replace-objects", "show", "-s", `--format=${format}`, commit]);
      const metadata = (await show("%an%n%ae%n%cn%n%ce")).trimEnd().split("\n");
      check.add(metadata, commitCoauthorTrailers(await show("%B")), commit);
    }
    check.assert();
  }
  const inputs = command.inputFiles ?? [];
  const diffTree = ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "-r", "-m"];
  for (const commit of inputs.length > 0 ? commits : []) {
    const changed = (await git([...diffTree, "--no-renames", commit])).split("\0");
    const touches = (path: string) =>
      inputs.some(
        ({ path: file }) =>
          path === file || path.startsWith(`${file}/`) || file.startsWith(`${path}/`),
      );
    if (changed.some((path) => path && touches(path)))
      throw new Error("private runner input cannot enter candidate history");
  }
}

export function publicationRecoveryHandler(
  store: Db,
  publish: PublishReceipt,
  scope: RunScope,
  now: () => number = Date.now,
) {
  return async (job: Job, context: JobContext): Promise<void> => {
    const { receiptId } = (job.payload ?? {}) as { receiptId?: unknown };
    if (typeof receiptId !== "string") return;
    const receipt = await store.run((q) => runBundleSteps(q, { id: receiptId }));
    const head =
      receipt?.kind === "candidate" && receipt.status === "ready" && receipt.candidateSha;
    if (!receipt || !head || !receipt.outcome) return;
    const key = { runId: receipt.runId, generation: receipt.generation };
    const label = `publication recovery run=${receipt.runId} generation=${receipt.generation}`;
    const recorded = (q: Q) => runnerResultForCommandSteps(q, key, receipt.commandId);
    if ((await store.run(recorded)) !== null) return;
    // Without a push the lost work ends with its turn wait, so the lost-runner retry runs the turn.
    // A handler that lost its claim, or one racing a recorded result, leaves the work alone.
    const giveUp = async (why: string) => {
      const ended = await store.transaction(function* (q) {
        if (!(yield* context.isCurrentSteps(q)) || (yield* recorded(q)) !== null) return false;
        yield* endLostRunnerWorkSteps(q, receipt.runId, receipt.generation, now(), false);
        return true;
      });
      wakeRunWatches(store, receipt.runId);
      journal(`${label} ${why}${ended ? "" : "; the claim changed or a result was recorded"}`);
    };
    const current = await store.run((q) => currentSteps(q, receipt, scope));
    if (current === null) return giveUp("skipped: the run is no longer current");
    const { branch, command } = current;
    const beforePush = async (history: CandidateHistory) => {
      await checkHistory(command, head, history).catch((error: unknown) => {
        throw new PublicationRefused(error instanceof Error ? error.message : String(error));
      });
      context.signal.throwIfAborted();
      const still = await store.run(function* (q) {
        if (!(yield* context.isCurrentSteps(q))) return null;
        return yield* currentSteps(q, receipt, scope);
      });
      if (still === null) throw new PublicationRefused("the run, generation or job claim changed");
    };
    try {
      await publish(receipt, { ref: branch, expected: receipt.expectedHead, beforePush });
    } catch (error) {
      if (!(error instanceof BranchMovedError) && !(error instanceof PublicationRefused))
        throw error;
      return giveUp(`did not publish ${branch}: ${error.message}`);
    }
    const result = RunnerResultSchema.parse({ ...(receipt.outcome as object), candidateSha: head });
    const payload = JSON.stringify(result);
    const woke = await store.transaction(function* (q) {
      if (!(yield* context.isCurrentSteps(q))) return null;
      const still = yield* currentSteps(q, receipt, scope);
      if (still === null || (yield* recorded(q)) !== null) return null;
      const input = { ...key, runnerId: still.runnerId, command: still.command };
      return (yield* recordRunnerResultSteps(q, { ...input, result, payload, at: now() })).woke;
    });
    if (woke) emitJobReady(store);
    wakeRunWatches(store, receipt.runId);
    const recordedNote = woke === null ? " but recorded nothing: the run or claim changed" : "";
    journal(`${label} published ${head} to ${branch}${recordedNote}`);
  };
}
