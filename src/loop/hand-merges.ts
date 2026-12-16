import { JOB_KIND } from "../core";
import {
  activeItemQuestionsSteps,
  advanceLinearSessionGenerationSteps,
  applyWorkItemEventSteps,
  closeLinkAskSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  getWorkItemSteps,
  listHandMergeCandidatesSteps,
  lockWorkItemStateSteps,
  openLinkAsksSteps,
  recordConfirmedRemoteMergeSteps,
  getLinearSessionSteps,
  mergeStopRequestedSteps,
  type ConfirmedRemoteMerge,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import {
  answerQuestionSteps,
  cancelItemQuestionsSteps,
  cancelQuestionSteps,
  getQuestionSteps,
  removeLinkAskUrlSteps,
} from "../questions";

export const HAND_MERGE_SWEEP_JOB = "merge.hand-merge.sweep";
export const HAND_MERGE_SWEEP_MS = 5 * 60_000;
export const HAND_MERGE_NOTE = "The pull request was merged on GitHub.";
const SWEEP_LIMIT = 50;
const READS_AT_ONCE = 10;
const JOURNAL_EVERY_MS = 60 * 60_000;
const READ_LIMIT_MS = 10_000;

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("GitHub read timed out")), READ_LIMIT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type Merge = Omit<ConfirmedRemoteMerge, "itemId" | "confirmedAt">;
type Read = (
  item: WorkItemRecord,
  write: (line: string) => void,
) => Promise<Merge | null | "unknown">;
export type HandMergeSweep = {
  after: { asked: number; id: string } | null;
  journaled: Map<string, number>;
};

export async function sweepHandMerges(input: {
  store: Db;
  read: Read;
  now: () => number;
  state: HandMergeSweep;
  journal: (line: string) => void;
}): Promise<string[]> {
  const { state } = input;
  for (const [id, at] of state.journaled)
    if (input.now() - at >= JOURNAL_EVERY_MS) state.journaled.delete(id);
  const list = (after: HandMergeSweep["after"]) =>
    input.store.run((q) => listHandMergeCandidatesSteps(q, SWEEP_LIMIT, after));
  let rows = await list(state.after);
  if (rows.length === 0 && state.after) rows = await list(null);
  state.after = rows.length < SWEEP_LIMIT ? null : rows.at(-1)!;
  const pending = rows.map((row) => row.id);
  const entered: string[] = [];
  const check = async (id: string) => {
    const write = (line: string) => {
      if (state.journaled.has(id)) return;
      state.journaled.set(id, input.now());
      input.journal(line);
    };
    try {
      const item = await input.store.run((q) => getWorkItemSteps(q, id));
      const merge = item && (await within(input.read(item, write)));
      if (merge === "unknown") write(`item ${id} hand-merge check: GitHub read failed`);
      if (!merge || merge === "unknown") return;
      const now = input.now();
      if (await input.store.transaction((q) => enterHandMergedSteps(q, item, merge, now)))
        entered.push(id);
    } catch (error) {
      write(
        `item ${id} hand-merge check failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  };
  await Promise.all(
    Array.from({ length: READS_AT_ONCE }, async () => {
      for (let id = pending.shift(); id !== undefined; id = pending.shift()) await check(id);
    }),
  );
  if (entered.length > 0) {
    emitJobReady(input.store);
    input.journal(`pull requests merged on GitHub while waiting: items=${entered.join(",")}`);
  }
  return entered;
}

function* enterHandMergedSteps(
  q: Q,
  item: WorkItemRecord,
  merge: Merge,
  now: number,
): Steps<boolean> {
  const itemId = item.id;
  const locked = yield* lockWorkItemStateSteps(q, itemId);
  if (!locked || !["awaiting_input", "paused"].includes(locked.state) || locked.cancelRequested)
    return false;
  if (yield* mergeStopRequestedSteps(q, itemId)) return false;
  const sessionId = item.sessionKey ?? itemId;
  if (((yield* getLinearSessionSteps(q, sessionId))?.stoppedAt ?? null) !== null)
    yield* advanceLinearSessionGenerationSteps(q, sessionId, { now });
  const questions = [];
  for (const { id } of yield* activeItemQuestionsSteps(q, itemId))
    questions.push((yield* getQuestionSteps(q, id))!);
  for (const question of questions)
    if (question.status === "queued") yield* cancelQuestionSteps(q, question.id, now);
  for (const question of questions)
    if (question.status === "open")
      yield* answerQuestionSteps(q, question.id, {
        answer: HAND_MERGE_NOTE,
        answeredBy: "paws",
        now,
      });
  yield* cancelItemQuestionsSteps(q, itemId, now);
  for (const ask of yield* openLinkAsksSteps(q, itemId)) {
    yield* closeLinkAskSteps(q, ask.questionId, {
      reason: "cancelled",
      note: HAND_MERGE_NOTE,
      now,
    });
    yield* removeLinkAskUrlSteps(q, ask.questionId, now);
  }
  yield* recordConfirmedRemoteMergeSteps(q, { ...merge, itemId, confirmedAt: now });
  yield* applyWorkItemEventSteps(q, itemId, "closeout_accepted", { now });
  yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.merge,
    jobKey: `merge:${itemId}:hand-merged`,
    payload: { itemId, summary: HAND_MERGE_NOTE },
    now,
  });
  return true;
}
