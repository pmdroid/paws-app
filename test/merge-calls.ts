import { eq } from "drizzle-orm";
import type { CodeHost } from "../src/plugins";
import {
  askDeliverySteps,
  beginExecutionSteps,
  claimExecutionJobSteps,
  MERGE_EXECUTION,
  mergeExecutionSteps,
  settleExecutionSteps,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { joinFakeWorkspaceSteps } from "./fake-workspace";

/* Why: Leaves the merge as a control plane does that stops right after the request. The request itself is over. */
export function* beginMergeCallSteps(
  q: Q,
  itemId: string,
  head: string,
  now: number,
  pull: { repository: string; number: number } = { repository: "acme/app", number: 1 },
): Steps<string> {
  yield* joinFakeWorkspaceSteps(q, itemId, true);
  const input = { itemId, ...pull, url: null, head, base: "base" };
  const id = yield* askDeliverySteps(q, MERGE_EXECUTION, input, now);
  const job = yield* claimExecutionJobSteps(q, id, now, 1);
  yield* beginExecutionSteps(q, job!, id, now);
  const { execution } = q.t;
  yield* q.exec(q.orm.update(execution).set({ deadlineAt: now }).where(eq(execution.id, id)));
  return id;
}

export const beginMergeCall = (...[db, ...rest]: [Db, string, string, number]) =>
  db.transaction((q) => beginMergeCallSteps(q, ...rest));

export function* endMergeCallSteps(q: Q, itemId: string, now = 0): Steps<void> {
  const merge = yield* mergeExecutionSteps(q, itemId);
  const result = { merged: false, outcome: "refused" };
  if (merge) yield* settleExecutionSteps(q, merge.id, result, now);
}

export const endMergeCall = (db: Db, itemId: string) =>
  db.transaction((q) => endMergeCallSteps(q, itemId));

/* Why: A code host that shows one open pull request at this commit. */
export function openPullHost(head: string): Pick<CodeHost, "changes"> {
  const read = async () => ({ state: "ready", value: { state: "open", head: { commit: head } } });
  return { changes: { read } } as unknown as Pick<CodeHost, "changes">;
}
