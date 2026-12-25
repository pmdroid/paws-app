import { createHash, randomUUID } from "node:crypto";
import {
  claimNextJobSteps,
  completeJobSteps,
  deleteIdleQueueJobsSteps,
  enqueueJobOnce,
  enqueueJobOnceSteps,
  failJobSteps,
  getJobSteps,
  rearmDeadJobSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";

type RotatingCredential = { accessToken: string; refreshToken: string | null };

export class CredentialUnusableError extends Error {}

export async function refreshCredential<T extends RotatingCredential>(input: {
  db: Db;
  identity: string;
  read: (q: Q) => Steps<T | null>;
  write: (q: Q, value: T) => Steps<unknown>;
  refresh: (value: T, signal: AbortSignal) => Promise<T>;
  needsRefresh?: (value: T) => boolean;
  leaseMs?: number;
}): Promise<T> {
  const store = input.db;
  const read = () => store.run((q) => input.read(q));
  const original = await read();
  if (original && input.needsRefresh && !input.needsRefresh(original)) return original;
  if (original?.refreshToken == null)
    throw new CredentialUnusableError("No refresh token is stored. Reconnect the integration.");
  const queue = `oauth.refresh.${digest(input.identity)}.${digest(original.refreshToken)}`;
  const id = await enqueueJobOnce(store, { queue, jobKey: queue, maxAttempts: 10 });
  const workerId = `oauth:${process.pid}:${randomUUID()}`;
  const leaseMs = input.leaseMs ?? 30_000;
  for (;;) {
    const current = await read();
    if (current === null)
      throw new CredentialUnusableError("Integration credentials were removed.");
    if (changed(original, current)) return current;
    const state = await store.run((q) => getJobSteps(q, id));
    if (state?.status === "dead" || state?.status === "done" || state?.status === "cancelled") {
      const latest = await read();
      if (latest !== null && changed(original, latest)) return latest;
      if (state.status === "dead" && latest !== null) {
        await store.run((q) => rearmDeadJobSteps(q, id));
        continue;
      }
      throw new Error("Integration refresh could not complete. Reconnect the integration.");
    }
    const job = await store.run((q) =>
      claimNextJobSteps(q, { workerId, leaseMs, queues: [queue] }),
    );
    if (job === null) {
      await Bun.sleep(50);
      continue;
    }
    try {
      const next = await input.refresh(current, AbortSignal.timeout(Math.min(15_000, leaseMs / 2)));
      const published = await store.transaction(function* (q) {
        const held = yield* getJobSteps(q, id);
        if (held?.lockedBy !== job.lockedBy || (held.lockedUntil ?? 0) <= Date.now()) return null;
        const latest = yield* input.read(q);
        if (latest === null)
          throw new CredentialUnusableError("Integration credentials were removed.");
        const now = Date.now();
        const latestClaim = yield* getJobSteps(q, id);
        if (latestClaim?.lockedBy !== job.lockedBy || (latestClaim.lockedUntil ?? 0) <= now)
          return null;
        if (changed(original, latest)) {
          yield* completeJobSteps(q, job, now);
          return latest;
        }
        yield* input.write(q, next);
        yield* completeJobSteps(q, job, now);
        return next;
      });
      if (published !== null) return published;
    } catch (error) {
      await store.run((q) =>
        failJobSteps(q, job, new Error("Integration token refresh failed."), { baseMs: 100 }),
      );
      throw new Error("Integration token refresh failed. Retry or reconnect the integration.", {
        cause: error,
      });
    }
  }
}

/* Invariant: Ends the refresh slot for this refresh token in the caller's transaction, so a refresh that starts later finds it done and spends nothing. False while another process holds the slot. */
export function* closeCredentialRefreshSteps(
  q: Q,
  identity: string,
  refreshToken: string,
): Steps<boolean> {
  const queue = `oauth.refresh.${digest(identity)}.${digest(refreshToken)}`;
  const { id } = yield* enqueueJobOnceSteps(q, { queue, jobKey: queue, maxAttempts: 10 });
  const state = yield* getJobSteps(q, id);
  if (state?.status === "done" || state?.status === "cancelled" || state?.status === "dead")
    return true;
  const job = yield* claimNextJobSteps(q, {
    workerId: "oauth:adopt",
    leaseMs: 30_000,
    queues: [queue],
  });
  if (job === null) return false;
  yield* completeJobSteps(q, job);
  return true;
}

export function* clearCredentialRefreshSteps(q: Q, identity: string): Steps<void> {
  yield* deleteIdleQueueJobsSteps(q, `oauth.refresh.${digest(identity)}.`);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function changed(a: RotatingCredential, b: RotatingCredential): boolean {
  return a.accessToken !== b.accessToken || a.refreshToken !== b.refreshToken;
}
