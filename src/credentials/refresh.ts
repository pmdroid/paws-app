import { createHash, randomUUID } from "node:crypto";
import {
  claimNextJobSteps,
  completeJobSteps,
  deleteIdleQueueJobsSteps,
  enqueueJobOnce,
  failJobSteps,
  getJobSteps,
  reenqueueJobSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";

type RotatingCredential = { accessToken: string; refreshToken: string | null };

export async function refreshCredential<T extends RotatingCredential>(input: {
  db: Db;
  identity: string;
  read: (q: Q) => Steps<T | null>;
  write: (q: Q, value: T) => Steps<unknown>;
  refresh: (value: T, signal: AbortSignal) => Promise<T>;
  leaseMs?: number;
}): Promise<T> {
  const store = input.db;
  const read = () => store.run((q) => input.read(q));
  const original = await read();
  if (original?.refreshToken == null)
    throw new Error("No refresh token is stored. Reconnect the integration.");
  const queue = refreshQueue(input.identity, original.refreshToken);
  const id = await enqueueJobOnce(store, { queue, jobKey: queue, maxAttempts: 10 });
  const workerId = `oauth:${process.pid}:${randomUUID()}`;
  const leaseMs = input.leaseMs ?? 30_000;
  for (;;) {
    const current = await read();
    if (current === null) throw new Error("Integration credentials were removed.");
    if (changed(original, current)) return current;
    const state = await store.run((q) => getJobSteps(q, id));
    if (state?.status === "dead" || state?.status === "done" || state?.status === "cancelled") {
      const latest = await read();
      if (latest !== null && changed(original, latest)) return latest;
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
        if (latest === null) throw new Error("Integration credentials were removed.");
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
    } catch {
      await store.run((q) =>
        failJobSteps(q, job, new Error("Integration token refresh failed."), { baseMs: 100 }),
      );
      throw new Error("Integration token refresh failed. Retry or reconnect the integration.");
    }
  }
}

export function* clearCredentialRefreshSteps(q: Q, identity: string): Steps<void> {
  yield* deleteIdleQueueJobsSteps(q, `oauth.refresh.${digest(identity)}.`);
}

export function* rearmCredentialRefreshSteps(
  q: Q,
  identity: string,
  refreshToken: string,
): Steps<void> {
  const queue = refreshQueue(identity, refreshToken);
  yield* reenqueueJobSteps(q, { queue, jobKey: queue, maxAttempts: 10 });
}

function refreshQueue(identity: string, refreshToken: string): string {
  return `oauth.refresh.${digest(identity)}.${digest(refreshToken)}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function changed(a: RotatingCredential, b: RotatingCredential): boolean {
  return a.accessToken !== b.accessToken || a.refreshToken !== b.refreshToken;
}
