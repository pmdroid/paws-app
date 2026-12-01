import { normalizeFailure } from "../core";
import {
  claimStartupProbeSteps,
  deleteStartupPausesSteps,
  getWorkItemRepositorySteps,
  listStartupPausesSteps,
  recordStartupFailureSteps,
  saveStartupPauseSteps,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";

export const STARTUP_PAUSE_ITEMS = 3;
export const STARTUP_PAUSE_WINDOW_MS = 30 * 60_000;
export const STARTUP_PROBE_EVERY_MS = 30 * 60_000;

export function startupPauseLine(message: string): string {
  return `Paused: ${message}. ${STARTUP_PAUSE_ITEMS} items failed to start in ${STARTUP_PAUSE_WINDOW_MS / 60_000} minutes; Paws tries one again every ${STARTUP_PROBE_EVERY_MS / 60_000} minutes.`;
}

function shown(message: string): string {
  const line = (message.trim().split("\n")[0] ?? "").replace(/[.\s]+$/, "");
  return line.length > 300 ? `${line.slice(0, 299)}…` : line || "the agent did not start";
}

function* repositoryOf(q: Q, itemId: string): Steps<string | null> {
  const bound = yield* getWorkItemRepositorySteps(q, itemId);
  return bound ? `${bound.owner}/${bound.repo}`.toLowerCase() : null;
}

export function* startupFailedSteps(
  q: Q,
  input: { itemId: string; message: string; at: number },
): Steps<void> {
  const repository = yield* repositoryOf(q, input.itemId);
  if (repository === null) return;
  if ((yield* listStartupPausesSteps(q)).some((pause) => pause.repository === repository)) return;
  const signature = normalizeFailure(input.message);
  const items = yield* recordStartupFailureSteps(q, {
    repository,
    signature,
    itemId: input.itemId,
    at: input.at,
    since: input.at - STARTUP_PAUSE_WINDOW_MS,
  });
  if (items < STARTUP_PAUSE_ITEMS) return;
  yield* deleteStartupPausesSteps(q, repository);
  yield* saveStartupPauseSteps(q, {
    repository,
    line: startupPauseLine(shown(input.message)),
    since: input.at,
    probeAt: input.at + STARTUP_PROBE_EVERY_MS,
  });
  journal(`startup pause ${repository}: ${items} items failed to start with "${signature}"`);
}

export function* startupPausedSteps(q: Q, itemId: string, now: number): Steps<string | null> {
  const repository = yield* repositoryOf(q, itemId);
  if (repository === null) return null;
  const next = now + STARTUP_PROBE_EVERY_MS;
  return (yield* claimStartupProbeSteps(q, { repository, now, next }))?.line ?? null;
}

export function* startupProbeStartedSteps(q: Q, itemId: string): Steps<void> {
  const repository = yield* repositoryOf(q, itemId);
  if (repository !== null) yield* liftStartupPausesSteps(q, repository, `${itemId} started`);
}

export function* liftStartupPausesSteps(q: Q, repository: string | null, why: string): Steps<void> {
  for (const lifted of yield* deleteStartupPausesSteps(q, repository?.toLowerCase()))
    journal(`startup pause ${lifted} lifted: ${why}`);
}
