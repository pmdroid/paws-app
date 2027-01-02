import {
  JOB_KIND,
  ordinal,
  OUTBOX_ACTIVITY,
  OWNER_CAP_WAIT,
  queueLine,
  RunnerModelUnavailable,
} from "../core";
import {
  currentItemQueueWaitSteps,
  enqueueOutboxOnceSteps,
  fixRoundsSteps,
  getQueuePosition,
  getWorkItemSteps,
  hasOpenItemJobSteps,
  latestRestartEventSteps,
  missingModelOptions,
  usageLimitLine,
  type Db,
  type ItemRunnerVerdicts,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { overlapLine, type ItemWait } from "../scheduler";
import { askStoppedBlockersSteps } from "./stopped-blockers";
import { queuedNoticeSteps } from "./fix-round-notice";
import { questionSession } from "./item-reads";
import { postSteps } from "./progress-posts";
import { sessionProgressSteps } from "./session-activity";

export type WaitNoteState = {
  readonly store: Db;
  readonly waitFaces: () => Map<string, string>;
  readonly now: () => number;
  readonly jobCurrentSteps: (q: Q, itemId: string) => Steps<boolean>;
  readonly askMissingModelSteps: (
    q: Q,
    item: WorkItemRecord,
    missing: RunnerModelUnavailable,
  ) => Steps<boolean>;
  readonly fixAttemptLimit: (item: WorkItemRecord, reason: string) => Promise<number>;
};

export async function noteWaits(
  state: WaitNoteState,
  waits: readonly ItemWait[],
  modelVerdicts?: ReadonlyMap<string, ItemRunnerVerdicts>,
  blocked: readonly string[] = [],
  origin?: string | null,
): Promise<void> {
  for (const id of blocked)
    await state.store.transaction(function* (q) {
      const item = yield* getWorkItemSteps(q, id, true);
      if (item?.state === "queued" && !item.cancelRequested)
        yield* askStoppedBlockersSteps(q, item, state.now(), origin);
    });

  const current = new Set(waits.map((wait) => wait.itemId));
  const faces = state.waitFaces();
  for (const itemId of faces.keys()) if (!current.has(itemId)) faces.delete(itemId);
  for (const given of waits) {
    const wait = sortedWait(given);
    const restart = wait.kind === "runner" ? wait.restart : undefined;
    const round = restart ? await state.store.run((q) => fixRoundsSteps(q, wait.itemId)) : 0;
    const face = JSON.stringify([wait, round]);
    if (faces.get(wait.itemId) === face) continue;
    const limit = restart ? await restartLimit(state, wait.itemId, restart) : 0;
    await state.store.transaction((q) =>
      noteWaitSteps(state, q, { wait, face, round, limit }, modelVerdicts?.get(wait.itemId)),
    );
  }
}

// Why: The limit is in the repository, so only an item whose session shows it reads it.
async function restartLimit(state: WaitNoteState, itemId: string, reason: string): Promise<number> {
  const item = await state.store.run(function* (q) {
    const current = yield* getWorkItemSteps(q, itemId);
    return current && (yield* sessionProgressSteps(state, q, current)) ? current : null;
  });
  return item ? state.fixAttemptLimit(item, reason) : 0;
}

function* noteWaitSteps(
  state: WaitNoteState,
  q: Q,
  { wait, face, round, limit }: { wait: ItemWait; face: string; round: number; limit: number },
  verdicts?: ItemRunnerVerdicts,
): Steps<void> {
  const item = yield* getWorkItemSteps(q, wait.itemId, wait.kind === "runner" && !!verdicts?.model);
  if (!item || item.version !== wait.version) return;
  if (wait.kind === "runner" && verdicts?.model) {
    const options = missingModelOptions(verdicts.runners);
    if (
      options &&
      (yield* state.askMissingModelSteps(
        q,
        item,
        new RunnerModelUnavailable("implementer", verdicts.agent, verdicts.model, options, []),
      ))
    )
      return;
  }
  if (wait.kind === "runner" && wait.reminderKey && wait.noRunner) {
    yield* postSteps(state, q, item, "thought", wait.noRunner, wait.reminderKey, {
      whileQueued: true,
    });
    state.waitFaces().set(wait.itemId, face);
    if (!wait.restart) return;
  }
  const progress = yield* sessionProgressSteps(state, q, item);
  if (!progress) return;
  const name = item.key;
  if (wait.kind === "blocked") {
    const blockers = wait.blockers.length ? wait.blockers.join(", ") : "a blocking issue";
    yield* progress.wait(q, `Waiting for ${blockers}`, `${name}: waiting for ${blockers}`, true);
  } else if (wait.kind === "overlap") {
    const reason = overlapLine(wait.blocker, wait.files, wait.start);
    yield* progress.wait(
      q,
      reason.charAt(0).toUpperCase() + reason.slice(1),
      `${name} held: ${reason}`,
      true,
    );
  } else if (wait.kind === "runner" && wait.restart) {
    const reason = wait.capped ? OWNER_CAP_WAIT : wait.noRunner;
    const restarted = yield* latestRestartEventSteps(q, item.id);
    if (restarted) yield* progress.restart(q, wait.restart, round, restarted.version, limit);
    yield* progress.restartWait(
      q,
      `${name}: waiting${wait.capped ? "" : " for a runner"} to ${
        wait.restart === "ci"
          ? `fix CI (${round} of ${limit})`
          : wait.restart === "review"
            ? `address the review (${round} of ${limit})`
            : wait.restart === "conflict"
              ? "resolve a merge conflict"
              : `fix Closeout findings (${round} of ${limit})`
      }${reason ? ". " + reason : ""}`,
    );
  } else if (wait.kind === "runner" && wait.capped)
    yield* progress.wait(
      q,
      "Wait for the owner to finish another task",
      `${name}: ${OWNER_CAP_WAIT}`,
    );
  else if (wait.kind === "runner")
    yield* progress.wait(
      q,
      "Wait for a runner",
      wait.noRunner
        ? `${name}: ${wait.noRunner}`
        : wait.position === null
          ? `${name}: waiting for a runner`
          : `${name}: ${ordinal(wait.position)} in line for a runner`,
    );
  else if (wait.kind === "paused")
    yield* progress.status(q, `${name}: paused by ${wait.by ?? "a workspace member"}`);
  else if (wait.kind === "startup_pause")
    yield* progress.wait(q, "Wait for new starts to resume", `${name}: ${wait.line}`, true);
  else yield* progress.status(q, `${name}: recovering an interrupted turn`);
  state.waitFaces().set(wait.itemId, face);
}

export async function noteQueued(state: WaitNoteState, itemIds: readonly string[]): Promise<void> {
  const now = state.now();
  for (const id of itemIds) {
    const item = await state.store.run((q) => getWorkItemSteps(q, id));
    if (!item || item.state !== "queued" || item.cancelRequested) continue;
    if (await state.store.run((q) => hasOpenItemJobSteps(q, JOB_KIND.start, item.id))) continue;
    const name = item.key;
    const wait = await state.store.run((q) => currentItemQueueWaitSteps(q, id));
    const position = await getQueuePosition(state.store, item.id);
    const queued = position?.waitingFor;
    const reason =
      wait && wait.slot?.code !== "free_runner"
        ? { kind: "runner" as const, text: wait.line }
        : queued?.kind === "slots"
          ? null
          : queued;
    const line = reason
      ? reason.kind === "quota"
        ? usageLimitLine(reason.agentLabel ?? reason.agent ?? "The agent", reason.until ?? null)
        : reason.text.replace(/\.$/, "")
      : "Waiting for a free runner";
    await state.store.transaction((q) => queuedNoticeSteps(q, item.id, now));
    const sessionId = questionSession(item);
    await state.store.transaction((q) =>
      enqueueOutboxOnceSteps(q, {
        target: OUTBOX_ACTIVITY.target,
        op: OUTBOX_ACTIVITY.op,
        orderingKey: sessionId,
        idempotencyKey: `queued:${item.id}:${item.version}${reason ? `:${reason.kind}:${reason.text}` : ""}`,
        payload: {
          sessionId,
          itemId: item.id,
          kind: "thought",
          body: wait?.capped
            ? `Queued. ${line}.`
            : reason
              ? reason.kind === "quota"
                ? `Queued. ${line}. Paws starts ${name} when the quota is back or a runner can take it.`
                : `Queued. ${line}. Paws starts ${name} once a runner can take it.`
              : `${position ? queueLine(position) : "Queued. Waiting for a free runner."} Paws starts ${name} when a slot frees.`,
        },
        now,
      }),
    );
  }
}

function sortedWait(wait: ItemWait): ItemWait {
  const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  if (wait.kind === "blocked") return { ...wait, blockers: wait.blockers.toSorted(natural) };
  if (wait.kind === "overlap") return { ...wait, files: wait.files.toSorted(natural) };
  return wait;
}
