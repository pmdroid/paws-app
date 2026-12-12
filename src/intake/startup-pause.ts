import { normalizeFailure } from "../core";
import {
  deleteStartupPausesSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  lockActiveStartupPauseSteps,
  lockStartupPauseSteps,
  saveStartupPauseSteps,
  type Q,
  type Steps,
  type StartupFailure,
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

export function startupProbeLive(
  item: { state: string; cancelRequested: number | boolean } | null | undefined,
): boolean {
  return (
    !!item && (item.state === "running" || item.state === "recovering") && !item.cancelRequested
  );
}

type StartupFailureInput = {
  itemId: string;
  message: string;
  at: number;
  stage?: string;
};

export function recordRepeatedFailure(
  previous: readonly StartupFailure[],
  input: StartupFailureInput,
) {
  const normalized = normalizeFailure(input.message);
  const signature = input.stage ? `${input.stage}: ${normalized}` : normalized;
  const failures = [
    ...previous.filter(
      (failure) =>
        input.at - failure.at < STARTUP_PAUSE_WINDOW_MS &&
        (failure.itemId !== input.itemId || failure.signature !== signature),
    ),
    { itemId: input.itemId, signature, at: input.at },
  ];
  const items = new Set(failures.filter((f) => f.signature === signature).map((f) => f.itemId));
  return { signature, failures, count: items.size };
}

export function* startupFailedSteps(q: Q, input: StartupFailureInput): Steps<void> {
  const repository = yield* repositoryOf(q, input.itemId);
  if (repository === null) return;
  const pause = yield* lockStartupPauseSteps(q, repository);
  if (pause.line !== null) {
    if (pause.probeItemId === input.itemId)
      yield* saveStartupPauseSteps(q, {
        ...pause,
        probeItemId: null,
        probeAt: input.at + STARTUP_PROBE_EVERY_MS,
      });
    return;
  }
  const { signature, failures, count } = recordRepeatedFailure(pause.failures, input);
  if (count < STARTUP_PAUSE_ITEMS) return yield* saveStartupPauseSteps(q, { ...pause, failures });
  yield* saveStartupPauseSteps(q, {
    repository,
    failures: [],
    line: startupPauseLine(shown(input.message)),
    since: input.at,
    probeAt: input.at + STARTUP_PROBE_EVERY_MS,
    probeItemId: null,
  });
  journal(`startup pause ${repository}: ${count} items failed to start with "${signature}"`);
}

/** With `write` false, answers without locking the pause or claiming the probe. */
export function* startupPausedSteps(
  q: Q,
  itemId: string,
  now: number,
  write = true,
): Steps<string | null> {
  const repository = yield* repositoryOf(q, itemId);
  const pause =
    repository === null ? null : yield* lockActiveStartupPauseSteps(q, repository, write);
  if (!pause || pause.probeItemId === itemId) return null;
  const probe = pause.probeItemId === null ? null : yield* getWorkItemSteps(q, pause.probeItemId);
  if (startupProbeLive(probe) || now < pause.probeAt) return pause.line;
  if (!write) return null;
  yield* saveStartupPauseSteps(q, {
    ...pause,
    probeItemId: itemId,
    probeAt: now + STARTUP_PROBE_EVERY_MS,
  });
  return null;
}

export function* startupProbeStartedSteps(q: Q, itemId: string): Steps<void> {
  for (const lifted of yield* deleteStartupPausesSteps(q, { probeItemId: itemId }))
    journal(`startup pause ${lifted} lifted: probe ${itemId} started`);
}

export function* liftStartupPausesSteps(q: Q, repository: string | null, why: string): Steps<void> {
  const where = repository === null ? {} : { repository: repository.toLowerCase() };
  for (const lifted of yield* deleteStartupPausesSteps(q, where))
    journal(`startup pause ${lifted} lifted: ${why}`);
}

type GitHubDelivery = {
  ref?: unknown;
  deleted?: unknown;
  action?: unknown;
  repository?: { full_name?: unknown; default_branch?: unknown };
  pull_request?: { merged?: unknown; base?: { ref?: unknown } };
};

export function mainCommitRepository(event: string, parsed: unknown): string | null {
  const body = parsed as GitHubDelivery;
  const name = body.repository?.full_name;
  const main = body.repository?.default_branch;
  if (typeof name !== "string" || typeof main !== "string") return null;
  const pushed = event === "push" && body.ref === `refs/heads/${main}` && body.deleted !== true;
  const pull = body.pull_request;
  const merged =
    event === "pull_request" &&
    body.action === "closed" &&
    pull?.merged === true &&
    pull.base?.ref === main;
  return pushed || merged ? name : null;
}
