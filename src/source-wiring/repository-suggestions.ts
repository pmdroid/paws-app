import type { IssueProvider } from "../plugins";

const TIMEOUT_MS = 15_000;

export function repositoryHintsReader(provider: (instance: string) => IssueProvider | undefined) {
  return async (
    { instance, externalId }: { instance: string; externalId: string },
    signal: AbortSignal,
  ) => {
    const source = provider(instance);
    if (!source?.repositoryHints) return null;
    signal.throwIfAborted();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const cancelled = Promise.withResolvers<never>();
    const stop = () => cancelled.reject(bounded.reason);
    bounded.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([
        source.repositoryHints(externalId, { signal: bounded }),
        cancelled.promise,
      ]);
    } catch {
      signal.throwIfAborted();
      // Security: A plugin error may contain credentials from its source.
      throw new Error("The source could not supply repository hints.");
    } finally {
      bounded.removeEventListener("abort", stop);
    }
  };
}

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
