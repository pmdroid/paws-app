import {
  activeItemQuestionsSteps,
  emitJobReady,
  getWorkItemSteps,
  listHandMergeCandidatesSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { answerQuestionSteps, cancelItemQuestionsSteps } from "../questions";
import { mergeAcceptedWorkSteps } from "./accepted-work";

export const HAND_MERGE_SWEEP_JOB = "merge.hand-merge.sweep";
export const HAND_MERGE_SWEEP_MS = 5 * 60_000;
export const HAND_MERGE_NOTE = "The pull request was merged on GitHub.";
const SWEEP_LIMIT = 50;
const JOURNAL_EVERY_MS = 60 * 60_000;

type Read = (item: WorkItemRecord, write: (line: string) => void) => Promise<unknown>;

export async function sweepHandMerges(input: {
  store: Db;
  read: Read;
  now: () => number;
  journaled: Map<string, number>;
  journal: (line: string) => void;
}): Promise<string[]> {
  const entered: string[] = [];
  const ids = await input.store.run((q) => listHandMergeCandidatesSteps(q, SWEEP_LIMIT));
  for (const id of ids) {
    const write = (line: string) => {
      const last = input.journaled.get(id);
      if (last !== undefined && input.now() - last < JOURNAL_EVERY_MS) return;
      input.journaled.set(id, input.now());
      input.journal(line);
    };
    try {
      const item = await input.store.run((q) => getWorkItemSteps(q, id));
      if (item === null) continue;
      const merge = await input.read(item, write);
      if (merge === "unknown")
        write(`item ${item.linearIdentifier} hand-merge check: GitHub read failed`);
      if (merge === null || typeof merge !== "object") continue;
      const now = input.now();
      if (await input.store.transaction((q) => enterHandMergedSteps(q, id, now))) entered.push(id);
    } catch (error) {
      write(
        `item ${id} hand-merge check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (entered.length > 0) {
    emitJobReady(input.store);
    input.journal(`pull requests merged on GitHub while waiting: items=${entered.join(",")}`);
  }
  return entered;
}

function* enterHandMergedSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.state !== "awaiting_input" && item?.state !== "paused") return false;
  if (!(yield* mergeAcceptedWorkSteps(q, itemId, { now }))) return false;
  for (const question of yield* activeItemQuestionsSteps(q, itemId))
    yield* answerQuestionSteps(q, question.id, {
      answer: HAND_MERGE_NOTE,
      answeredBy: "paws",
      now,
    });
  yield* cancelItemQuestionsSteps(q, itemId, now);
  return true;
}
