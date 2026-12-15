import {
  emitJobReady,
  getWorkItemSteps,
  saveCheckpointSteps,
  saveCloseoutRecoverySteps,
  type CloseoutProgressRecord,
  type LinkAskRounds,
  type WorkItemRecord,
  type Db,
} from "../db";
import { reviewRoundsDetail, type StoredQuestion } from "../questions";
import type { CloseoutHelp } from "./closeout-help";
import { askWithLinkSteps } from "./link-ask";

/** The rounds a Keep going grants, read from the exhausted check: "4 of 4 allowed failed review attempts used." */
export function reviewRoundLimit(detail: string | null | undefined): number | null {
  const match = /of (\d+) allowed failed review attempts/.exec(detail ?? "");
  return match ? Number(match[1]) : null;
}

/**
 * Review attempts ran out: ask the delegator or the project lead on the item
 * page whether to rethink the approach, keep going, or stop. The recovery row
 * keeps the retry baseline, so Rethink and Keep going start a new round budget.
 */
export async function askReviewRounds(
  store: Db,
  input: {
    item: WorkItemRecord;
    help: CloseoutHelp;
    rounds: LinkAskRounds;
    findings?: string;
    publicUrl: string | null;
    now: number;
  },
): Promise<StoredQuestion | null> {
  const asked = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, input.item.id);
    if (item === null || item.state === "cancelled") return null;
    const { question } = yield* askWithLinkSteps(q, {
      item,
      runId: item.currentRunId,
      kind: "rounds",
      head: input.help.head,
      detail: reviewRoundsDetail(input.rounds),
      ...(input.findings ? { findings: input.findings } : {}),
      rounds: input.rounds,
      publicUrl: input.publicUrl,
      now: input.now,
    });
    yield* saveCloseoutRecoverySteps(q, { ...input.help, questionId: question.id });
    yield* saveCheckpointSteps(q, item.id, {
      phase: "awaiting_input",
      baseSha: input.help.base,
      wipCommit: input.help.head,
    });
    return question;
  });
  if (asked !== null) emitJobReady(store);
  return asked;
}

export function newP1sTwoRoundsRunning(
  runs: readonly CloseoutProgressRecord[],
  head: string,
  since: number | null,
): number | null {
  const decided = runs
    .filter((run) => ![null, "superseded", "running"].includes(run.decision))
    .toSorted((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  const current = decided.findLast((run) => run.head === head);
  if (current === undefined) return null;
  const key = (run: CloseoutProgressRecord) => [run.itemId, run.taskId, run.policyDigest].join();
  const after = (at: number | null | undefined) => (at ?? Infinity) > (since ?? -1);
  const latest = [...new Map(decided.map((run) => [run.head, run])).values()].filter(
    (run) => key(run) === key(current) && reviews(run).length > 0 && after(run.finishedAt),
  );
  if (latest.some((run) => run.evaluationStartedAt == null)) return null;
  const rounds = latest
    .filter((run) => after(run.evaluationStartedAt))
    .toSorted((a, b) => a.evaluationStartedAt! - b.evaluationStartedAt!);
  if (rounds.length < 2 || rounds.at(-1)?.head !== head) return null;
  const unknown = (run: CloseoutProgressRecord) =>
    reviews(run).some((step) => step.findingLocations?.includes(null) !== false);
  if (rounds.slice(-3).some(unknown)) return null;
  const locations = (run: CloseoutProgressRecord | undefined, p1s: boolean) =>
    (run ? reviews(run) : [])
      .filter((step) => !p1s || step.state === "failed")
      .flatMap((step) =>
        step
          .findingLocations!.filter(
            (_, at) =>
              !p1s || (step.findingSeverities?.[at] === "P1" && !step.preExisting?.includes(at)),
          )
          .map((location) => location!.trim()),
      );
  const fresh = (index: number) => {
    const seen = new Set(locations(rounds[index - 1], false));
    return locations(rounds[index], true).some((location) => !seen.has(location));
  };
  return fresh(rounds.length - 1) && fresh(rounds.length - 2) ? rounds.length : null;
}

function reviews(run: CloseoutProgressRecord) {
  const done = ["passed", "failed", "exhausted"];
  return run.steps.filter((step) => step.kind === "review" && done.includes(step.state));
}
