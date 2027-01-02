import { isAt, JOB_KIND, RunnerModelUnavailable } from "../core";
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
  // Why: A model that somebody already answered for isn't asked about again, until the offer changes.
  readonly askedModels: () => Map<string, string>;
  readonly now: () => number;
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
      if (item && isAt(item, "slot") && !item.cancelRequested)
        yield* askStoppedBlockersSteps(q, item, state.now(), origin);
    });

  const asked = state.askedModels();
  const current = new Set(waits.map((wait) => wait.itemId));
  for (const itemId of asked.keys()) if (!current.has(itemId)) asked.delete(itemId);
  for (const wait of waits) {
    const verdicts = modelVerdicts?.get(wait.itemId);
    if (wait.kind !== "runner" || !verdicts?.model) continue;
    const { agent, model } = verdicts;
    const options = missingModelOptions(verdicts.runners);
    const face = JSON.stringify([wait.version, agent, model, options?.toSorted()]);
    if (!options || asked.get(wait.itemId) === face) continue;
    await state.store.transaction(function* (q) {
      const item = yield* getWorkItemSteps(q, wait.itemId, true);
      if (!item || item.version !== wait.version) return;
      const missing = new RunnerModelUnavailable("implementer", agent, model, options, []);
      if (!(yield* state.askMissingModelSteps(q, item, missing))) asked.set(wait.itemId, face);
    });
  }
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
      if (!item || !isAt(item, "slot") || item.cancelRequested) return;
      if (yield* hasOpenItemJobSteps(q, JOB_KIND.start, item.id)) return;
      yield* queuedNoticeSteps(q, item.id, now);
    });
}
