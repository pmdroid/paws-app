import { JOB_KIND, RunnerModelUnavailable } from "../core";
import {
  getWorkItemSteps,
  hasOpenItemJobSteps,
  missingModelOptions,
  type Db,
  type ItemRunnerVerdicts,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { ItemWait } from "../scheduler";
import { askStoppedBlockersSteps } from "./stopped-blockers";
import { queuedNoticeSteps } from "./fix-round-notice";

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
  state.waitFaces().set(wait.itemId, face);
}

/* Why: The status says what queued work waits for. Only the pull request gets a note of its own. */
export async function noteQueued(
  state: Pick<WaitNoteState, "store" | "now">,
  itemIds: readonly string[],
): Promise<void> {
  const now = state.now();
  for (const id of itemIds)
    await state.store.transaction(function* (q) {
      const item = yield* getWorkItemSteps(q, id);
      if (!item || item.state !== "queued" || item.cancelRequested) return;
      if (yield* hasOpenItemJobSteps(q, JOB_KIND.start, item.id)) return;
      yield* queuedNoticeSteps(q, item.id, now);
    });
}

function sortedWait(wait: ItemWait): ItemWait {
  const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  if (wait.kind === "blocked") return { ...wait, blockers: wait.blockers.toSorted(natural) };
  if (wait.kind === "overlap") return { ...wait, files: wait.files.toSorted(natural) };
  return wait;
}
