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
import type { taskReviewRecords } from "../closeout";
import { reviewRoundsDetail, type StoredQuestion } from "../questions";
import type { CloseoutHelp } from "./closeout-help";
import { askWithLinkSteps } from "./link-ask";
import { acceptedReviewRecords } from "./open-findings";

/** The rounds a Keep going grants, read from the exhausted check: "4 of 4 allowed failed review attempts used." */
export function reviewRoundLimit(detail: string | null | undefined): number | null {
  const match = /of (\d+) allowed failed review attempts/.exec(detail ?? "");
  return match ? Number(match[1]) : null;
}

export function newP1sTwoRoundsRunning(
  heads: readonly string[],
  runs: readonly CloseoutProgressRecord[],
  records: Awaited<ReturnType<typeof taskReviewRecords>>,
): boolean {
  const latest = new Map(
    runs.flatMap((run) =>
      run.steps.map((step) => [`${run.head} ${step.id}`, { ...step, head: run.head }]),
    ),
  );
  const rounds = heads.map((head) =>
    acceptedReviewRecords(
      [...latest.values()].filter(
        (step) =>
          step.head === head &&
          step.kind === "review" &&
          (step.state === "failed" || step.state === "exhausted"),
      ),
      records.filter((record) => record.head === head),
    ).flatMap(({ review, record }) =>
      record.findings.filter((_, index) => !review.preExisting?.includes(index)),
    ),
  );
  const fresh = (index: number) =>
    rounds[index]!.some(
      (finding) =>
        finding.severity === "P1" &&
        !rounds[index - 1]?.some((prior) => prior.location.trim() === finding.location.trim()),
    );
  return rounds.length >= 2 && fresh(rounds.length - 1) && fresh(rounds.length - 2);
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
