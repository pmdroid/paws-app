import { lastPostedAtSteps, type Q, type Steps } from "../db";

export const HOST_DISK_FULL_THOUGHT =
  "Paused: the Paws host is out of disk space. It retries when space is free.";
const HOUR_MS = 60 * 60_000;

export function* hostDiskFullThoughtKeySteps(
  q: Q,
  itemId: string,
  now: number,
): Steps<string | null> {
  const last = yield* lastPostedAtSteps(q, itemId, "disk_full");
  return last > 0 && now - last < HOUR_MS ? null : `disk-full:${itemId}:${now}`;
}
