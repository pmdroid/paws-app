import type { readMergeReadiness } from "../../packages/plugin-github/src/github/readiness";

type Read = typeof readMergeReadiness;

/* Why: A failed read is tried three times, as Paws does before it acts on one. */
export async function waitForReadiness(
  read: Read,
  {
    sleep = async () => {},
    onWait,
    once = false,
    ...input
  }: Parameters<Read>[0] & {
    sleep?: (ms: number) => Promise<void>;
    onWait?: (message: string) => Promise<void>;
    once?: boolean;
  },
): ReturnType<Read> {
  let failedReads = 0;
  for (;;) {
    const result = await read(input);
    const unread = result.outcome === "blocked" && result.message.startsWith("could not read");
    if (unread ? ++failedReads === 3 : result.outcome !== "pending" || once) return result;
    if (!unread) await onWait?.(result.message);
    await sleep(10_000);
  }
}
