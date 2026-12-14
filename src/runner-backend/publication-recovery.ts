import {
  assertDescendsFromAny,
  candidateBases,
  commitAttributionCheck,
  commitCoauthorTrailers,
} from "../core";
import {
  emitJobReady,
  endLostRunnerWorkSteps,
  enqueueJobOnceSteps,
  getPublishedHeadSteps,
  getRunSteps,
  getWorkItemSteps,
  jobStatusByKeySteps,
  lostRunnerWorkCommandSteps,
  publicationRecoveryJobKey,
  runBundleSteps,
  runnerCommandEnvelopeSteps,
  runnerResultForCommandSteps,
  runnerResultMatchesSteps,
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
import { RunnerResultSchema, type RunnerCommand, type RunnerResult } from "../runner-protocol";
import { recordRunnerResultSteps } from "../runner-results";

export const PUBLICATION_RECOVERY_JOB = "recover_publication";

export type CandidateHistory = { git: (args: string[]) => Promise<string> };

export type PublishReceipt = (
  receipt: RunBundleRow,
  publication: {
    ref: string;
    expected: string | null;
    beforePush: (history: CandidateHistory) => Promise<void>;
  },
) => Promise<void>;

type LostWork = { id: string; runId: string; generation: number };
type RunCommand = Extract<RunnerCommand, { type: "run" }>;

class PublicationRefused extends Error {}

const jobKey = (work: { runId: string; generation: number }) =>
  publicationRecoveryJobKey(work.runId, work.generation);

export function* recoverLostPublicationSteps(q: Q, work: LostWork, at: number): Steps<boolean> {
  const address = { runId: work.runId, generation: work.generation };
  const receipt = yield* runBundleSteps(q, { ...address, kind: "candidate", sequence: 0 });
  if (receipt?.status !== "ready" || receipt.commandId !== work.id || !receipt.outcome)
    return false;
  yield* endLostRunnerWorkSteps(q, work.runId, work.generation, at);
  const payload = { receiptId: receipt.id };
  yield* enqueueJobOnceSteps(q, {
    ...{ queue: PUBLICATION_RECOVERY_JOB, jobKey: jobKey(work), payload, now: at },
  });
  return true;
}

export function* recoveringPublicationSteps(q: Q, runId: string) {
  return (yield* lostRunnerWorkCommandSteps(q, runId)) ?? null;
}

function* currentSteps(q: Q, receipt: RunBundleRow) {
  const item = yield* getWorkItemSteps(q, receipt.itemId);
  const run = yield* getRunSteps(q, receipt.runId);
  const work = yield* runnerWorkAssignmentSteps(q, receipt.runId);
  if (
    !item ||
    item.state === "cancelled" ||
    item.currentRunId !== receipt.runId ||
    run?.status !== "active" ||
    work?.generation !== receipt.generation ||
    work.commandId !== receipt.commandId
  )
    return null;
  const envelope = yield* runnerCommandEnvelopeSteps(q, receipt.commandId);
  if (envelope === null) return null;
  const { payload } = JSON.parse(envelope) as { payload: string };
  const command = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as RunnerCommand;
  if (command.type !== "run" || command.repository.baseSha !== receipt.baseSha) return null;
  const expected = receipt.expectedHead ?? (yield* getPublishedHeadSteps(q, item.id));
  return { branch: item.branchName, command, runnerId: work.runnerId, expected };
}

async function checkHistory(command: RunCommand, head: string, { git }: CandidateHistory) {
  const known = await candidateBases(git, command.repository.baseSha);
  if (command.repository.mainSha) known.push(command.repository.mainSha);
  const present = async (sha: string) =>
    git(["cat-file", "-e", `${sha}^{commit}`]).then(
      () => true,
      () => false,
    );
  const bases: string[] = [];
  for (const sha of known) if (await present(sha)) bases.push(sha);
  try {
    await assertDescendsFromAny(git, bases, head);
  } catch {
    throw new PublicationRefused("the candidate does not descend from the command's base");
  }
  const excluded = bases.filter((base) => base !== head).map((base) => `^${base}`);
  const commits = (await git(["rev-list", head, ...excluded])).split("\n").filter(Boolean);
  if (command.commitPolicy) {
    const check = commitAttributionCheck(command.commitPolicy);
    for (const commit of commits) {
      const show = (format: string) =>
        git(["--no-replace-objects", "show", "-s", `--format=${format}`, commit]);
      const metadata = (await show("%an%n%ae%n%cn%n%ce")).trimEnd().split("\n");
      check.add(metadata, commitCoauthorTrailers(await show("%B")), commit);
    }
    try {
      check.assert();
    } catch (error) {
      throw new PublicationRefused(String(error instanceof Error ? error.message : error));
    }
  }
  if (!command.inputFiles?.length) return;
  for (const commit of commits) {
    const args = ["diff-tree", "--root", "--no-commit-id", "--name-only", "-z", "-r", "-m"];
    const changed = (await git([...args, "--no-renames", commit])).split("\0");
    const inputs = command.inputFiles;
    if (
      changed.some((path) =>
        inputs.some(
          (file) =>
            path === file.path ||
            path.startsWith(`${file.path}/`) ||
            file.path.startsWith(`${path}/`),
        ),
      )
    )
      throw new PublicationRefused("Private runner input cannot enter candidate history");
  }
}

export function publicationRecoveryHandler(
  store: Db,
  publish: PublishReceipt,
  now: () => number = Date.now,
) {
  return async (job: Job, context?: JobContext): Promise<void> => {
    const { receiptId } = (job.payload ?? {}) as { receiptId?: unknown };
    if (typeof receiptId !== "string") return;
    const receipt = await store.run((q) => runBundleSteps(q, { id: receiptId }));
    if (receipt?.status !== "ready" || !receipt.candidateSha || !receipt.outcome) return;
    const head = receipt.candidateSha;
    const label = `publication recovery run=${receipt.runId} generation=${receipt.generation}`;
    const claimed = function* (q: Q) {
      return context ? yield* context.isCurrentSteps(q) : true;
    };
    try {
      const current = await store.run((q) => currentSteps(q, receipt));
      if (current === null) {
        journal(`${label} skipped: the run, command or generation is no longer current`);
        return;
      }
      const { branch, command, expected } = current;
      const beforePush = async (history: CandidateHistory) => {
        await checkHistory(command, head, history);
        context?.signal.throwIfAborted();
        const still = await store.run(function* (q) {
          return (yield* claimed(q)) ? yield* currentSteps(q, receipt) : null;
        });
        if (still?.expected !== expected)
          throw new PublicationRefused("the run, command, generation or job claim changed");
      };
      try {
        await publish(receipt, { ref: branch, expected, beforePush });
      } catch (error) {
        if (!(error instanceof BranchMovedError) && !(error instanceof PublicationRefused))
          throw error;
        journal(`${label} did not publish to ${branch}: ${error.message}; the turn runs again`);
        return;
      }
      const result = { ...(receipt.outcome as object), candidateSha: head };
      const parsed = RunnerResultSchema.parse(result);
      const payload = JSON.stringify(parsed);
      const key = { runId: receipt.runId, generation: receipt.generation };
      const woke = await store.transaction(function* (q) {
        const still = (yield* claimed(q)) ? yield* currentSteps(q, receipt) : null;
        if (still === null) return null;
        if ((yield* runnerResultMatchesSteps(q, key, payload)) !== null) return false;
        const recorded = yield* recordRunnerResultSteps(q, {
          ...{ ...key, runnerId: still.runnerId, command: still.command },
          ...{ result: parsed, payload, at: now() },
        });
        return recorded.woke;
      });
      if (woke) emitJobReady(store);
      journal(
        woke === null
          ? `${label} pushed ${receipt.candidateSha}, but the run had moved on`
          : `${label} published ${receipt.candidateSha} to ${branch}`,
      );
    } finally {
      wakeRunWatches(store, receipt.runId);
    }
  };
}

export async function awaitRecoveredPublication(
  store: Db,
  work: LostWork,
  wait: () => Promise<void>,
): Promise<RunnerResult | null> {
  for (;;) {
    const status = await store.run((q) => jobStatusByKeySteps(q, jobKey(work)));
    if (status === null) return null;
    if (status !== "pending" && status !== "running") break;
    await wait();
  }
  const payload = await store.run((q) => runnerResultForCommandSteps(q, work, work.id));
  return payload === null ? null : RunnerResultSchema.parse(JSON.parse(payload));
}
