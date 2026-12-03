import type { GateResult } from "../closeout";
import { JOB_KIND, OUTBOX_ACTIVITY } from "../core";
import {
  checkHoldKey,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  getCloseoutProgressSteps,
  getWorkItemSteps,
  type CloseoutStepRecord,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import {
  CHECK_HOLD_RECHECK_MS,
  checkHoldProbeSteps,
  closeoutChecksSteps,
  type CheckOutcome,
} from "../intake";

const FAILING = new Set(["failed", "exhausted", "missing", "stale", "invalid", "untrusted"]);

function failingChecks(result: GateResult) {
  const approvals = new Set((result.ruleApprovals ?? []).map((rule) => rule.id));
  return (result.decision?.items ?? []).filter(
    (check) => !approvals.has(check.id) && FAILING.has(check.state),
  );
}

export function* holdForCheckSteps(
  q: Q,
  item: WorkItemRecord,
  input: {
    result: GateResult | undefined;
    repository: string;
    now: number;
    steps?: CloseoutStepRecord[];
    jobId?: number;
  },
): Steps<string | null> {
  const { result } = input;
  if (!result?.decision) return null;
  const steps =
    input.steps ?? (yield* getCloseoutProgressSteps(q, item.id, result.head))?.steps ?? [];
  const checks: CheckOutcome[] = result.decision.items.flatMap((check): CheckOutcome[] => {
    if (check.kind === "review") return [];
    if (check.state === "passed") return [{ id: check.id, failure: null }];
    if (check.state !== "failed" && check.state !== "exhausted") return [];
    const step = steps.find((entry) => entry.id === check.id);
    const failure = [step?.detail ?? "", (step?.stderr ?? "").slice(-1000)].join("\n").trim();
    return [{ id: check.id, failure: failure || check.message }];
  });
  const held = yield* closeoutChecksSteps(q, {
    repository: input.repository,
    itemId: item.id,
    at: input.now,
    policy: result.decision.policy.digest,
    checks,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
  });
  const failing = failingChecks(result);
  const current = yield* getWorkItemSteps(q, item.id);
  if (
    failing.length === 0 ||
    !failing.every((check) => held.has(check.id)) ||
    current?.state !== "verifying" ||
    current.cancelRequested
  )
    return null;
  const checkId = failing[0]!.id;
  const line = held.get(checkId)!;
  yield* parkSteps(q, current, checkHoldKey(input.repository.toLowerCase(), checkId), {
    runAt: input.now + CHECK_HOLD_RECHECK_MS,
    now: input.now,
  });
  yield* enqueueOutboxOnceSteps(q, {
    target: OUTBOX_ACTIVITY.target,
    op: OUTBOX_ACTIVITY.op,
    orderingKey: current.sessionKey ?? current.id,
    idempotencyKey: `check-hold:${current.id}:${result.head}:${checkId}`,
    payload: { sessionId: current.sessionKey ?? current.id, kind: "thought", body: line },
    now: input.now,
  });
  return line;
}

function* parkSteps(
  q: Q,
  item: WorkItemRecord,
  key: string,
  at: { runAt: number; now: number },
): Steps<boolean> {
  const { inserted } = yield* enqueueJobOnceSteps(q, {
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
  return inserted;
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
