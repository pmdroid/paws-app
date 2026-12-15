import {
  emitJobReady,
  getWorkItemSteps,
  saveCheckpointSteps,
  saveCloseoutRecoverySteps,
  type CloseoutProgressRecord,
  type CloseoutStepRecord,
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

export function newP1sTwoRoundsRunning(
  runs: readonly CloseoutProgressRecord[],
  head: string,
  since: number,
): number | null {
  const decided = runs.filter((run) => run.decision !== null && run.decision !== "superseded");
  const current = decided.findLast((run) => run.head === head);
  const failed = (step: CloseoutStepRecord) =>
    step.kind === "review" && (step.state === "failed" || step.state === "exhausted");
  const latest = new Map<string, CloseoutProgressRecord>();
  for (const run of decided.toSorted((left, right) => left.startedAt - right.startedAt))
    if (run.base === current?.base && run.policyDigest === current.policyDigest)
      latest.set(run.head, run);
  const rounds = [...latest.values()]
    .filter((run) => run.steps.some(failed))
    .map((run) => ({
      run,
      findings: run.steps.flatMap((step) =>
        (step.findings ?? "").split(/\n(?=P[0-3] )/).flatMap((line, index) => {
          const location = /^P[0-3] (.*?): /s.exec(line)?.[1]?.trim();
          const p1 =
            failed(step) &&
            step.findingSeverities?.[index] === "P1" &&
            "P1" <= (step.failOn ?? "") &&
            !step.preExisting?.includes(index);
          return location === undefined ? [] : [{ location, p1 }];
        }),
      ),
    }));
  const fresh = (index: number) =>
    rounds[index]!.findings.some(
      (finding) =>
        finding.p1 &&
        !rounds[index - 1]?.findings.some((prior) => prior.location === finding.location),
    );
  const count = rounds.filter((round) => round.run.startedAt > since).length;
  const last = rounds.at(-1)?.run.head === head ? rounds.length - 1 : -1;
  return count >= 2 && last > 0 && fresh(last) && fresh(last - 1) ? count : null;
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
      ...(input.rounds.early
        ? { title: `Review rounds aren't converging on ${input.help.head.slice(0, 7)}.` }
        : {}),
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
