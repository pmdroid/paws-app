import { lastPostSequenceSteps, type Q, type Steps } from "../db";
import type { PostKey } from "./session-activity";

export const HOST_DISK_FULL_THOUGHT =
  "Paused: the Paws host is out of disk space. It retries when space is free.";
const HOUR_MS = 60 * 60_000;

export function* hostDiskFullThoughtKeySteps(
  q: Q,
  itemId: string,
  now: number,
): Steps<PostKey | null> {
  const name = `disk-full:${itemId}`;
  const last = yield* lastPostSequenceSteps(q, itemId, name);
  return last > 0 && now - last < HOUR_MS
    ? null
    : { key: `${name}:${now}`, series: { name, number: now } };
}
