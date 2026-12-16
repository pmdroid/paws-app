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
  itemId: string,
  head: string,
  since: number | null,
): number | null {
  const decided = runs
    .filter((run) => run.itemId === itemId)
    .filter((run) => ![null, "superseded", "running"].includes(run.decision))
    .toSorted((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  const current = decided.findLast((run) => run.head === head);
  if (current === undefined) return null;
  const key = (run: CloseoutProgressRecord) => [run.taskId, run.policyDigest].join();
  const scoped = decided.filter((run) => key(run) === key(current));
  const rounds = [...new Map(scoped.map((run) => [run.head, run])).values()]
    .filter((run) => reviews(run).length > 0 && latest(run) > (since ?? -1))
    .toSorted((a, b) => latest(a) - latest(b));
  const counted = rounds.filter(
    (run) => stamp(run) !== null || since === null || run.startedAt > since,
  ).length;
  if (counted < 2 || rounds.at(-1) !== current) return null;
  const fresh = (index: number) => {
    const seen = (rounds[index - 1]?.steps ?? [])
      .filter((step) => step.kind === "review")
      .flatMap(
        (step) =>
          step.findingLocations ?? (reviews(rounds[index - 1]).includes(step) ? [null] : []),
      );
    if (seen.includes(null) || stamp(rounds[index]) === null) return false;
    const known = new Set(seen.map((location) => location!.trim()));
    return reviews(rounds[index]).some(
      (step) =>
        step.state === "failed" &&
        step.findingLocations?.some(
          (location, at) =>
            location !== null &&
            step.findingSeverities?.[at] === "P1" &&
            !step.preExisting?.includes(at) &&
            !known.has(location.trim()),
        ),
    );
  };
  return fresh(rounds.length - 1) && fresh(rounds.length - 2) ? counted : null;
}

function stamp(run?: CloseoutProgressRecord) {
  const known = reviews(run).flatMap((step) => step.evaluatedAt ?? []);
  return known.length > 0 ? Math.max(...known) : null;
}

function latest(run: CloseoutProgressRecord) {
  return stamp(run) ?? run.finishedAt ?? run.updatedAt;
}

function reviews(run?: CloseoutProgressRecord) {
  const done = ["passed", "failed", "exhausted"];
  return (run?.steps ?? []).filter((step) => step.kind === "review" && done.includes(step.state));
}
