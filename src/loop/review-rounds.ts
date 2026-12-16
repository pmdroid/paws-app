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
  const rounds = reviewedRounds(runs, itemId, head, since);
  if (rounds === null || rounds.length < 2) return null;
  return newP1s(rounds, rounds.length - 1) && newP1s(rounds, rounds.length - 2)
    ? rounds.length
    : null;
}

/** Whether the round at `head` found a P1 at a location the round before it didn't report. */
export function newP1sInLatestRound(
  runs: readonly CloseoutProgressRecord[],
  itemId: string,
  head: string,
): boolean {
  const rounds = reviewedRounds(runs, itemId, head, null);
  return rounds !== null && newP1s(rounds, rounds.length - 1, ["failed", "exhausted"]);
}

/** Over this many changed lines in the latest round, the rounds question recommends Split. */
export const SPLIT_RECOMMENDED_LINES = 600;

/** The reason the rounds question recommends Split, or undefined when Split isn't offered or more rounds may still converge. */
export function splitRecommendation(
  rounds: Pick<LinkAskRounds, "rounds" | "split">,
  foundNewP1s: boolean,
): string | undefined {
  if (!rounds.split) return undefined;
  const lines = rounds.rounds.at(-1)?.lines;
  if (lines !== undefined && lines > SPLIT_RECOMMENDED_LINES)
    return `The last round's diff is ${lines} lines.`;
  return foundNewP1s ? "The last round found new P1s." : undefined;
}

function reviewedRounds(
  runs: readonly CloseoutProgressRecord[],
  itemId: string,
  head: string,
  since: number | null,
): CloseoutProgressRecord[] | null {
  const decided = runs
    .filter((run) => run.itemId === itemId)
    .filter((run) => ![null, "superseded", "running"].includes(run.decision))
    .toSorted((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  const current = decided.findLast((run) => run.head === head);
  if (current === undefined) return null;
  const scoped = decided.filter(
    (run) =>
      run.policyDigest === current.policyDigest &&
      (current.taskId ? run.taskId === current.taskId : run.base === current.base),
  );
  const rounds = [...new Map(scoped.map((run) => [run.head, run])).values()]
    .filter((run) => reviews(run).length > 0 && run.startedAt > (since ?? -1))
    .toSorted((a, b) => a.startedAt - b.startedAt);
  return rounds.at(-1) === current ? rounds : null;
}

/** `exhausted` counts too for the budget-ending round, which Closeout publishes with its findings. */
function newP1s(
  rounds: readonly CloseoutProgressRecord[],
  index: number,
  counted: readonly string[] = ["failed"],
): boolean {
  const seen = (rounds[index - 1]?.steps ?? [])
    .filter((step) => step.kind === "review")
    .flatMap(
      (step) => step.findingLocations ?? (reviews(rounds[index - 1]).includes(step) ? [null] : []),
    );
  if (seen.includes(null)) return false;
  const known = new Set(seen.map((location) => location!.trim()));
  return reviews(rounds[index]).some(
    (step) =>
      counted.includes(step.state) &&
      step.findingLocations?.some(
        (location, at) =>
          location !== null &&
          step.findingSeverities?.[at] === "P1" &&
          !step.preExisting?.includes(at) &&
          !known.has(location.trim()),
      ),
  );
}

function reviews(run?: CloseoutProgressRecord) {
  const done = ["passed", "failed", "exhausted"];
  return (run?.steps ?? []).filter((step) => step.kind === "review" && done.includes(step.state));
}
