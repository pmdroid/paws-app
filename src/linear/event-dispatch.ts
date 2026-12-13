import { journalCaught } from "../journal";
import type { InboxStore } from "./inbox";

/** How long one delivery holds an inbox event before another process may claim it. */
export const DELIVERY_LEASE_MS = 2 * 60_000;

const flights = new WeakMap<InboxStore, Set<string>>();

export function flightsFor(store: InboxStore): Set<string> {
  let pending = flights.get(store);
  if (pending === undefined) {
    pending = new Set<string>();
    flights.set(store, pending);
  }
  return pending;
}

/**
 * Claims an inbox event for one delivery and renews the lease every quarter
 * lease while the delivery runs, so a slow delivery is not claimed twice.
 * Returns null when another owner holds it or the claim fails; `failed` hears
 * the failure so the caller can back off.
 */
export async function claimDelivery(
  store: InboxStore,
  dedupeKey: string,
  owner: string,
  now: () => number,
  operation: string,
  failed?: () => void,
): Promise<{ release(): Promise<void> } | null> {
  const lease = () => ({ owner, now: now(), leaseMs: DELIVERY_LEASE_MS });
  try {
    if ((await store.claim(dedupeKey, lease())) === null) return null;
  } catch (error) {
    journalCaught(error, `${operation}.claim`, null);
    failed?.();
    return null;
  }
  const renewal = setInterval(() => {
    store.renew(dedupeKey, lease()).catch((error: unknown) => {
      journalCaught(error, `${operation}.renew`, null);
    });
  }, DELIVERY_LEASE_MS / 4);
  renewal.unref?.();
  return {
    async release() {
      clearInterval(renewal);
      try {
        await store.release(dedupeKey, owner);
      } catch (error) {
        journalCaught(error, `${operation}.release`, null);
      }
    },
  };
}

export function isPawsStop(body: string | null): boolean {
  return body !== null && /^\/paws\s+stop\b/i.test(body.trim());
}
