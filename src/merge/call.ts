import type { Execution, MergeCame, MergeInput } from "../db";
import { canLand, type ExecutionKind } from "../executions";
import type { CodeHost } from "../plugins";
import type { MergeStep } from "./step";

const LOOK_AGAIN_MS = 60_000;
export const LOOK_MS = 30_000;
export const PENDING_MERGE = "Waiting for GitHub to confirm the previous merge outcome.";

export function pendingMergeOutcome(): MergeStep {
  return { kind: "wait", reason: "merge_outcome", message: PENDING_MERGE };
}

export type HostOf = (repository: string) => Pick<CodeHost, "changes" | "mergeQueue"> | null;

/* Invariant: Never merges. It sees what came of a merge call whose answer got lost, also when a person merged by hand.
 * After a call to the code host's merge queue, it also sees whether the pull request is in there.
 */
export function mergeKind(options: {
  hostOf: HostOf;
  now(): number;
  ended?(execution: Execution): Promise<void>;
}): ExecutionKind {
  const { hostOf, now, ended } = options;
  return {
    ...(ended ? { ended } : {}),
    async run({ input, deadlineAt }, signal) {
      const { repository, number, head, queue } = input as MergeInput;
      const host = hostOf(repository);
      const read = await host?.changes.read({ repository, number }, { signal });
      const unread = {
        later: now() + LOOK_AGAIN_MS,
        reason: "Waiting for the code host to show whether it merged.",
      };
      if (read?.state !== "ready") return unread;
      const change = read.value;
      const saw = (result: MergeCame) => ({ result: { ...result, looked: true } });
      if (change?.state === "merged") return saw({ merged: true, commit: change.mergeCommit });
      if (change?.state === "open" && change.head.commit === head) {
        const entry = queue && (await host?.mergeQueue?.read({ repository, number }, { signal }));
        /* Security: A host that shows no merge queue says nothing about a call to it. */
        if (queue && !entry?.known) return unread;
        if (entry?.known && entry.value.state === "merged")
          return saw({ merged: true, commit: entry.value.commit });
        if (entry?.known && entry.value.state === "queued")
          return saw({ merged: false, outcome: "queued" });
        return canLand(deadlineAt, now()) ?? saw({ merged: false, outcome: "not_merged" });
      }
      const how = change?.state === "open" ? "has another commit now" : "is closed";
      return {
        unclear: `Pull request #${number} ${change ? how : "is gone"}, and it isn't merged.`,
      };
    },
  };
}
