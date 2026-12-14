export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_CAP_MS = 60_000;
export const DEFAULT_LEASE_MS = 30_000;

/** Attempt is 1-based (the value stored after a claim). */
export function retryBackoffMs(
  attempt: number,
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  capMs = DEFAULT_BACKOFF_CAP_MS,
): number {
  const exponent = Math.min(20, Math.max(0, attempt - 1));
  return Math.min(capMs, baseMs * 2 ** exponent);
}
