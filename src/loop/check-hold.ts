import type { GateResult } from "../closeout";
import { isAt, JOB_KIND } from "../core";
import {
  checkHoldKey,
  closeoutWaitSteps,
  enqueueJobOnceSteps,
  getWorkItemSteps,
  type CloseoutStepRecord,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { CHECK_HOLD_RECHECK_MS, checkHoldProbeSteps, closeoutChecksSteps } from "../intake";

const FAILING = new Set(["failed", "exhausted", "missing", "stale", "invalid", "untrusted"]);

export function* holdForCheckSteps(
  q: Q,
  itemId: string,
  input: {
    result: GateResult;
    repository: string;
    now: number;
    steps?: CloseoutStepRecord[];
    jobId?: number;
  },
): Steps<string | null> {
  const { result } = input;
  if (!result.decision) return null;
  const items = result.decision.items;
  const brokenRule = items.some(
    ({ kind, state }) => kind === "rule" && (state === "failed" || state === "exhausted"),
  );
  const failing = items.filter(
    ({ kind, state, message }) =>
      FAILING.has(state) &&
      !(
        brokenRule &&
        kind !== "rule" &&
        state === "missing" &&
        message === "no evidence for this candidate and policy"
      ),
  );
  const checks = items.flatMap((check): { id: string; failure: string | null }[] => {
    if (check.kind === "review") return [];
    if (check.state === "passed") return [{ id: check.id, failure: null }];
    if (check.state !== "failed" && check.state !== "exhausted") return [];
    const step = input.steps?.find((entry) => entry.id === check.id);
    const failure = [step?.detail ?? "", (step?.stderr ?? "").slice(-1000)].join("\n").trim();
    return [{ id: check.id, failure: failure || check.message }];
  });
  const held = yield* closeoutChecksSteps(q, {
    repository: input.repository,
    itemId,
    at: input.now,
    policy: result.decision.policy.digest,
    checks,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
  });
  const checkId = failing.length === 1 ? failing[0]?.id : undefined;
  const line = checkId === undefined ? undefined : held.get(checkId);
  if (!line || checkId === undefined) {
    if (input.jobId !== undefined) yield* closeoutWaitSteps(q, itemId, null, input.now, "check");
    return null;
  }
  const current = yield* getWorkItemSteps(q, itemId);
  if (!current || !isAt(current, "closeout") || current.cancelRequested) return null;
  yield* closeoutWaitSteps(
    q,
    itemId,
    {
      reason: "check_hold",
      line,
      lookAt: input.now + CHECK_HOLD_RECHECK_MS,
      detail: { repository: input.repository, checkId },
    },
    input.now,
  );
  yield* parkSteps(q, current, checkHoldKey(input.repository.toLowerCase(), checkId), {
    runAt: input.now + CHECK_HOLD_RECHECK_MS,
    now: input.now,
  });
  return line;
}

function* parkSteps(
  q: Q,
  item: WorkItemRecord,
  key: string,
  at: { runAt: number; now: number },
): Steps<void> {
  yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.reverify,
    jobKey: `reverify:check-hold:${item.id}:${item.version}:${at.runAt}`,
    runAt: at.runAt,
    payload: {
      itemId: item.id,
      runId: item.currentRunId,
      reason: "check_hold",
      recheckHead: true,
      failClosed: true,
      checkHold: key,
      heldCheck: key.split("\n")[1],
    },
    now: at.now,
  });
}

export function* checkHoldParkedSteps(
  q: Q,
  item: WorkItemRecord,
  payload: unknown,
  now: number,
  jobId: number,
): Steps<boolean> {
  const key = (payload as { checkHold?: unknown } | null)?.checkHold;
  if (typeof key !== "string") return false;
  const wait = yield* checkHoldProbeSteps(q, key, now, jobId);
  if (wait === null) return false;
  yield* parkSteps(q, item, key, { runAt: wait.runAt, now });
  return true;
}
