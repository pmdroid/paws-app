import {
  checkHoldKey,
  deleteCheckHoldSteps,
  getWorkItemSteps,
  getJobSteps,
  listCheckHoldsSteps,
  lockCheckHoldSteps,
  releaseCheckHoldJobsSteps,
  runnerVersionsSteps,
  saveCheckHoldSteps,
  type CheckHold,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import { recordRepeatedFailure, STARTUP_PAUSE_ITEMS } from "./startup-pause";

export const CHECK_HOLD_RECHECK_MS = 10 * 60_000;

function checkHoldLine(checkId: string, failure: string): string {
  const line = (
    failure
      .trim()
      .split("\n")
      .findLast((entry) => entry.trim() !== "") ?? ""
  )
    .trim()
    .replace(/[.\s]+$/, "");
  const shown = line.length > 300 ? `${line.slice(0, 299)}…` : line || "the check failed";
  return `Closeout check \`${checkId}\` fails the same way on several items: ${shown}. Paws re-checks it every ${CHECK_HOLD_RECHECK_MS / 60_000} minutes.`;
}

function* liftSteps(q: Q, hold: CheckHold, why: string, now: number): Steps<void> {
  yield* deleteCheckHoldSteps(q, hold);
  const released = yield* releaseCheckHoldJobsSteps(
    q,
    checkHoldKey(hold.repository, hold.checkId),
    now,
  );
  journal(
    `check hold ${hold.repository} ${hold.checkId} lifted: ${why}; ${released} held items re-run Closeout`,
  );
}

export function* closeoutChecksSteps(
  q: Q,
  input: {
    repository: string;
    itemId: string;
    at: number;
    policy: string | null;
    checks: readonly { id: string; failure: string | null }[];
    jobId?: number;
  },
): Steps<Map<string, string>> {
  const repository = input.repository.toLowerCase();
  const context = JSON.stringify([input.policy, yield* runnerVersionsSteps(q)]);
  for (const hold of yield* listCheckHoldsSteps(q, repository)) {
    const outcome = input.checks.find((check) => check.id === hold.checkId);
    if (hold.context !== context)
      yield* liftSteps(q, hold, "the Closeout policy or a runner version changed", input.at);
    else if (hold.probeJobId === input.jobId && outcome?.failure === null)
      yield* liftSteps(q, hold, `the check passed for ${input.itemId}`, input.at);
  }
  const held = new Map<string, string>();
  let identifier: string | undefined;
  for (const check of input.checks) {
    if (check.failure === null) continue;
    const hold = yield* lockCheckHoldSteps(q, repository, check.id);
    if (hold.line !== null) {
      held.set(check.id, hold.line);
      continue;
    }
    identifier ??= (yield* getWorkItemSteps(q, input.itemId))?.key;
    const { signature, failures, count } = recordRepeatedFailure(
      hold.failures,
      {
        itemId: input.itemId,
        message: check.failure,
        at: input.at,
      },
      identifier,
    );
    if (count < STARTUP_PAUSE_ITEMS) {
      yield* saveCheckHoldSteps(q, { ...hold, failures });
      continue;
    }
    const line = checkHoldLine(check.id, check.failure);
    yield* saveCheckHoldSteps(q, {
      ...hold,
      failures: failures.filter((failure) => failure.signature === signature),
      line,
      context,
      probeAt: input.at + CHECK_HOLD_RECHECK_MS,
    });
    held.set(check.id, line);
    journal(`check hold ${repository} ${check.id}: ${count} items failed it with "${signature}"`);
  }
  return held;
}

export function* checkHoldProbeSteps(
  q: Q,
  key: string,
  now: number,
  jobId: number,
): Steps<{ runAt: number } | null> {
  const hold = (yield* listCheckHoldsSteps(q)).find(
    (entry) => checkHoldKey(entry.repository, entry.checkId) === key,
  );
  if (!hold) return null;
  if (now < hold.probeAt) return { runAt: hold.probeAt };
  const probe = hold.probeJobId === null ? null : yield* getJobSteps(q, hold.probeJobId);
  if (probe?.status === "running" && (probe.lockedUntil ?? 0) > now)
    return { runAt: now + CHECK_HOLD_RECHECK_MS };
  yield* saveCheckHoldSteps(q, {
    ...hold,
    probeAt: now + CHECK_HOLD_RECHECK_MS,
    probeJobId: jobId,
  });
  return null;
}

export function* liftCheckHoldsSteps(
  q: Q,
  repository: string | null,
  why: string,
  now: number,
): Steps<void> {
  const holds = yield* listCheckHoldsSteps(q, repository?.toLowerCase());
  for (const hold of holds) yield* liftSteps(q, hold, why, now);
}
