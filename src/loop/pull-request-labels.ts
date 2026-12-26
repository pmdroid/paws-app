import { hostPart } from "../code-host";
import type { ChangeRef, CodeHost } from "../plugins";

/* Why: Labels never hold back a pull request, so a problem becomes one line for the person. */
export async function draftLabelsLine(
  host: Pick<CodeHost, "setLabels">,
  change: ChangeRef,
  labels: readonly string[],
  signal?: AbortSignal,
): Promise<string | null> {
  const setLabels = hostPart(host, "setLabels");
  if ("state" in setLabels)
    return `Skipped pull request labels ${labels.join(", ")}: not available on this code host.`;
  try {
    const set = await setLabels(change, labels, signal ? { signal } : {});
    if (set.state === "ready") return null;
    return set.state === "refused"
      ? `Skipped pull request labels: ${set.message}`
      : `Couldn't add pull request labels: ${set.message}`;
  } catch (error) {
    return `Couldn't add pull request labels: ${error instanceof Error ? error.message : String(error)}`;
  }
}
