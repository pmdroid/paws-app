export function throttleWebhookSecretRefresh(now: () => number, refresh: () => Promise<void>) {
  let nextRefreshAt = -Infinity;
  let pending: Promise<void> | undefined;
  return async () => {
    if (pending) return pending;
    const startedAt = now();
    if (startedAt < nextRefreshAt) return;
    nextRefreshAt = startedAt + 5_000;
    pending = refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
