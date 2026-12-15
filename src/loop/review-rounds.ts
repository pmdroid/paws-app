import {
  emitJobReady,
  getWorkItemSteps,
  saveCheckpointSteps,
  saveCloseoutRecoverySteps,
  type LinkAskRounds,
  type WorkItemRecord,
  type Db,
} from "../db";
import type { taskReviewRecords } from "../closeout";
import { reviewFindingKey } from "../core";
import { reviewRoundsDetail, type StoredQuestion } from "../questions";
import type { CloseoutHelp } from "./closeout-help";
import { askWithLinkSteps } from "./link-ask";

/** The rounds a Keep going grants, read from the exhausted check: "4 of 4 allowed failed review attempts used." */
export function reviewRoundLimit(detail: string | null | undefined): number | null {
  const match = /of (\d+) allowed failed review attempts/.exec(detail ?? "");
  return match ? Number(match[1]) : null;
}

export function newP1sTwoRoundsRunning(
  records: Awaited<ReturnType<typeof taskReviewRecords>>,
  heads: readonly string[],
  reviews: readonly string[],
): boolean {
  const latest = new Map<string, (typeof records)[number]>();
  for (const record of records.filter((entry) => reviews.includes(entry.itemId))) {
    const key = `${record.head} ${record.itemId}`;
    if ((latest.get(key)?.attempt ?? 0) <= record.attempt) latest.set(key, record);
  }
  const rounds = heads.map((head) =>
    [...latest.values()]
      .filter((record) => record.head === head)
      .flatMap((record) =>
        record.findings.map(
          ({ severity, location, explanation }) =>
            [
              severity,
              record.itemId + reviewFindingKey({ repository: "", location, text: explanation }),
            ] as const,
        ),
      ),
  );
  const fresh = (index: number) =>
    rounds[index]!.some(
      ([level, key]) => level === "P1" && !rounds[index - 1]?.some((p) => p[1] === key),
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
