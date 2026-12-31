import {
  emitJobReady,
  MERGE_EXECUTION,
  PULL_EXECUTION,
  wakeMergeCallSteps,
  type Db,
  type MergeCame,
  type MergeInput,
} from "../db";
import type { ExecutionKinds } from "../executions";
import { mergeKind, type HostOf } from "../merge";
import { pullKind, type PullHostOf } from "./pull-execution";

/* Invariant: What the job loop does with a pull request call or a merge call that nobody finished. Both only look. */
export function deliveryKinds(options: {
  store: Db;
  hostOf(repository: string): (ReturnType<HostOf> & ReturnType<PullHostOf>) | null;
  now(): number;
}): ExecutionKinds {
  const { store, hostOf, now } = options;
  return {
    [PULL_EXECUTION]: pullKind({ hostOf, now }),
    [MERGE_EXECUTION]: mergeKind({
      ...{ hostOf, now },
      async ended({ input, result, state }) {
        if (state === "done" && !(result as MergeCame).looked) return;
        await store.run((q) => wakeMergeCallSteps(q, (input as MergeInput).itemId, now()));
        emitJobReady(store);
      },
    }),
  };
}
