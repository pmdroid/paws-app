import type { Execution, MergeCame, MergeInput } from "../db";
import type { ExecutionKind } from "../executions";
import type { CodeHost } from "../plugins";

const LOOK_AGAIN_MS = 60_000;

export type HostOf = (repository: string) => Pick<CodeHost, "changes"> | null;

/* Invariant: Never merges. It sees what came of a merge call whose answer got lost, also when a person merged by hand. */
export function mergeKind(options: {
  hostOf: HostOf;
  now(): number;
  ended?(execution: Execution): Promise<void>;
}): ExecutionKind {
  const { hostOf, now, ended } = options;
  return {
    ...(ended ? { ended } : {}),
    async run({ input }, signal) {
      const { repository, number, head } = input as MergeInput;
      const read = await hostOf(repository)?.changes.read({ repository, number }, { signal });
      if (read?.state !== "ready")
        return {
          later: now() + LOOK_AGAIN_MS,
          reason: "Waiting for the code host to show whether it merged.",
        };
      const change = read.value;
      const saw = (result: MergeCame) => ({ result: { ...result, looked: true } });
      if (change?.state === "merged") return saw({ merged: true, commit: change.mergeCommit });
      if (change?.state === "open" && change.head.commit === head)
        return saw({ merged: false, outcome: "not_merged" });
      const how = change?.state === "open" ? "has another commit now" : "is closed";
      return {
        unclear: `Pull request #${number} ${change ? how : "is gone"}, and it isn't merged.`,
      };
    },
  };
}
