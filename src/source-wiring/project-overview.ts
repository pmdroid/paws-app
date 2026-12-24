import type { IssueProvider } from "../plugins";

const TIMEOUT_MS = 15_000;
const MAX_LENGTH = 12_000;

/** Reads the project background of an issue from its source. Empty when the source has none. */
export function projectOverviewReader(
  provider: (instance: string) => IssueProvider | undefined,
): (issue: { instance: string; externalId: string }) => Promise<string> {
  return async ({ instance, externalId }) => {
    const source = provider(instance);
    if (source === undefined) throw new Error("The issue's source is not connected.");
    const text = await source.projectOverview?.(externalId, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return (text ?? "").trim().slice(0, MAX_LENGTH);
  };
}
