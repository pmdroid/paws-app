import { isAt } from "../core";
import {
  getWorkItemSteps,
  recordConfirmedRemoteMergeSteps,
  whileJobSlotReleased,
  type ConfirmedRemoteMerge,
  type Db,
  type Execution,
} from "../db";
import { Refused, type ExecutionKind } from "../executions";
import { landedSteps, type MergedInput } from "./block";

/* Invariant: What the code host says about the pull request of this work, or null when it can't tell now. */
export type ReadMerge = (
  itemId: string,
) => Promise<Omit<ConfirmedRemoteMerge, "itemId" | "confirmedAt"> | null>;

export function mergedKind(options: {
  store: Db;
  readMerge: ReadMerge;
  ended(execution: Execution): Promise<void>;
  now(): number;
}): ExecutionKind {
  const { store, readMerge, ended, now } = options;
  const landed = (itemId: string) =>
    store.run(function* (q) {
      const item = yield* getWorkItemSteps(q, itemId);
      if (!item || !isAt(item, "merged")) throw new Refused("The work isn't merged.");
      return yield* landedSteps(q, item);
    });
  return {
    ended,
    async run({ input }) {
      const { itemId } = input as MergedInput;
      if (!(await landed(itemId))) {
        const merge = await whileJobSlotReleased(() => readMerge(itemId));
        if (merge?.mergeSha)
          await store.transaction((q) =>
            recordConfirmedRemoteMergeSteps(q, { ...merge, itemId, confirmedAt: now() }),
          );
      }
      const gives = await landed(itemId);
      if (!gives) throw new Error("The code host doesn't name the merged commit yet.");
      return { result: { gives } };
    },
  };
}
