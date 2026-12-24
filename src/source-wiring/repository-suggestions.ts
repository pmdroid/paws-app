import type { IssueProvider } from "../plugins";

const TIMEOUT_MS = 15_000;

export function repositorySuggestionReader(
  provider: (instance: string) => IssueProvider | undefined,
) {
  return async (
    { instance, externalId }: { instance: string; externalId: string },
    candidates: readonly { hostname: string; repositoryFullName: string }[],
    signal: AbortSignal,
  ) => {
    const source = provider(instance);
    if (source === undefined) throw new Error("The issue's source is not connected.");
    const suggestions = await source.suggestRepositories?.(
      externalId,
      candidates.map((candidate) => candidate.repositoryFullName),
      { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) },
    );
    return (suggestions ?? []).map(({ repository, confidence }) => ({
      hostname: "github.com",
      repositoryFullName: repository,
      confidence,
    }));
  };
}
