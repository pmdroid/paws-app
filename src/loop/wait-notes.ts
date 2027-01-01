import { JOB_KIND, OUTBOX_ACTIVITY, queueLine, RunnerModelUnavailable } from "../core";
import {
  currentItemQueueWaitSteps,
  enqueueOutboxOnceSteps,
  getQueuePosition,
  getWorkItemSteps,
  hasOpenItemJobSteps,
  missingModelOptions,
  usageLimitLine,
  type Db,
  type ItemRunnerVerdicts,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { ItemWait } from "../scheduler";
import { askStoppedBlockersSteps } from "./stopped-blockers";
import { queuedNoticeSteps } from "./fix-round-notice";
import { questionSession } from "./item-reads";
import { postSteps } from "./progress-posts";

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
  for (const wait of waits)
    await state.store.transaction((q) =>
      noteWaitSteps(state, q, wait, modelVerdicts?.get(wait.itemId)),
    );
}

function* noteWaitSteps(
  state: WaitNoteState,
  q: Q,
  given: ItemWait,
  verdicts?: ItemRunnerVerdicts,
): Steps<void> {
  const wait = sortedWait(given);
  const face = JSON.stringify(wait);
  if (state.waitFaces().get(wait.itemId) === face) return;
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
  }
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
