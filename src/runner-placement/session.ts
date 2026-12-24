import {
  answeredRunQuestionSteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  largerRunnerIdsSteps,
  lastRunResultSteps,
  workspaceRunnerIdsSteps,
  itemSessionResultsSteps,
  runPlacementCommandSteps,
  runCheckedAwaySteps,
  inMergeQueueSteps,
  listWorkItemEventRowsSteps,
  restartedFromMergeQueueSteps,
  slotMovedFromSteps,
  type Q,
  type Steps,
} from "../db";
import { createHash } from "node:crypto";
import {
  OUT_OF_MEMORY_MOVE_BODY,
  OUT_OF_MEMORY_REASON,
  quotaSignal,
  RUNNER_MOVE,
  RUNNER_OVERLOADED_REASON,
} from "../core";
type SessionHolder = {
  runnerId: string;
  agent: string;
  sessionId: string;
  bindingId: string | null;
  runId: string;
  model: string | null;
  account?: { accountId: string; bindingId: string };
};

/** The runner and agent holding the item's last resumable session. */
export function* sessionHolderSteps(q: Q, itemId: string): Steps<SessionHolder | undefined> {
  const rows = yield* itemSessionResultsSteps(q, itemId);
  for (const row of rows) {
    const command = JSON.parse(
      Buffer.from((JSON.parse(row.envelope) as { payload: string }).payload, "base64url").toString(
        "utf8",
      ),
    ) as {
      runnerId?: string;
      runId?: string;
      checkpoint?: boolean;
      profile?: { agent?: string; model?: string | null };
      account?: { accountId: string; bindingId: string };
    };
    if (command.checkpoint === false) continue;
    const result = JSON.parse(row.payload) as {
      stopReason?: string;
      sessionId?: string;
      errorMessage?: string;
    };
    // An errored session may hold the prompt that failed; a usage-limit stop does not.
    const resumable =
      result.stopReason !== "error" ||
      (result.errorMessage !== undefined &&
        quotaSignal(result.errorMessage, row.receivedAt)?.state === "exhausted");
    return command.runnerId &&
      command.runId &&
      command.profile?.agent &&
      resumable &&
      result.sessionId
      ? {
          runnerId: command.runnerId,
          agent: command.profile.agent,
          sessionId: result.sessionId,
          bindingId: command.account?.bindingId ?? null,
          runId: command.runId,
          model: command.profile.model ?? null,
          ...(command.account ? { account: command.account } : {}),
        }
      : undefined;
  }
  return undefined;
}

/** Checks and reviews may run away from the session. Remember its host for the next turn. */
export function* runRunnerSteps(
  q: Q,
  input: {
    itemId: string;
    runId: string;
    continuesSession: boolean;
    sessionRunnerId?: string;
    /** The item's last session belongs to another agent. */
    agentChanged?: boolean;
  },
): Steps<{ previousRunnerId?: string; preferRunnerId?: string }> {
  const row = yield* runPlacementCommandSteps(q, input.runId);
  if (!row) return {};
  const merging = yield* inMergeQueueSteps(q, input.itemId);
  if (!input.continuesSession) return { preferRunnerId: row.runnerId };
  if (
    input.agentChanged &&
    !(yield* slotMovedFromSteps(q, input.itemId, input.runId, row.runnerId))
  )
    return { preferRunnerId: row.runnerId };
  if (
    input.continuesSession &&
    input.sessionRunnerId !== undefined &&
    input.sessionRunnerId !== row.runnerId &&
    (row.kind === "check" ||
      (row.kind === "review" &&
        (yield* runCheckedAwaySteps(q, input.runId, input.sessionRunnerId))))
  )
    return { previousRunnerId: input.sessionRunnerId };
  const backToSession =
    input.continuesSession &&
    input.sessionRunnerId !== undefined &&
    (merging || (yield* restartedFromMergeQueueSteps(q, input.itemId))) &&
    (row.kind === "review" ||
      (row.kind === "run" &&
        row.envelope !== null &&
        (
          JSON.parse(
            Buffer.from(
              (JSON.parse(row.envelope) as { payload: string }).payload,
              "base64url",
            ).toString("utf8"),
          ) as { checkpoint?: boolean }
        ).checkpoint === false));
  return { previousRunnerId: backToSession ? input.sessionRunnerId : row.runnerId };
}

export function* handedOverFromSteps(q: Q, itemId: string, runId?: string | null) {
  const row = yield* lastRunResultSteps(q, itemId);
  if (!row) return null;
  const result = JSON.parse(row.payload) as { handedOver?: boolean; failureReason?: string };
  const outOfMemory = result.failureReason === OUT_OF_MEMORY_REASON;
  const command = JSON.parse(
    Buffer.from((JSON.parse(row.envelope) as { payload: string }).payload, "base64url").toString(
      "utf8",
    ),
  ) as { issuedAt?: number; repository?: { owner?: string; repo?: string } };
  const reason = outOfMemory ? OUT_OF_MEMORY_REASON : RUNNER_OVERLOADED_REASON;
  const retryElsewhere =
    result.handedOver !== true &&
    ((yield* answeredRunQuestionSteps(q, row.runId, { reason }, command.issuedAt)) ===
      RUNNER_MOVE ||
      (outOfMemory && (yield* movedForMemorySteps(q, itemId))));
  if (
    result.handedOver !== true &&
    !retryElsewhere &&
    (yield* answeredRunQuestionSteps(q, row.runId, { kind: "agent" }, command.issuedAt)) !==
      "quieter-runner" &&
    !(yield* slotMovedFromSteps(q, itemId, row.runId, row.runnerId))
  )
    return null;
  const current = runId ? yield* runPlacementCommandSteps(q, runId) : undefined;
  if (current && current.runnerId !== row.runnerId) return null;

  const repository = command.repository;
  const needsMoreMemory = outOfMemory && retryElsewhere;
  const larger = needsMoreMemory ? new Set(yield* largerRunnerIdsSteps(q, row.runnerId)) : null;
  const exclude = larger
    ? (yield* workspaceRunnerIdsSteps(q, row.runnerId)).filter(
        (id) => id !== row.runnerId && !larger.has(id),
      )
    : [];
  return {
    from: row.runnerId,
    needsMoreMemory,
    exclude,
    ...(repository?.owner && repository.repo
      ? { repository: `${repository.owner}/${repository.repo}` }
      : {}),
  };
}

export function* itemWorkPlacementSteps(q: Q, itemId: string, agent: string) {
  const holder = yield* sessionHolderSteps(q, itemId);
  const sessionRunnerId = holder?.agent === agent ? holder.runnerId : undefined;
  const session =
    holder?.agent === agent && holder.bindingId !== null
      ? {
          runnerId: holder.runnerId,
          bindingId: holder.bindingId,
          accountId: holder.account?.accountId,
        }
      : undefined;
  const runId = (yield* getWorkItemSteps(q, itemId))?.currentRunId;
  const ownVm = hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId));
  const placement = runId
    ? yield* runRunnerSteps(q, {
        itemId,
        runId,
        continuesSession: true,
        ...(sessionRunnerId ? { sessionRunnerId } : {}),
        agentChanged: holder !== undefined && holder.agent !== agent,
      })
    : {};
  if (ownVm) delete placement.previousRunnerId;
  const move = yield* handedOverFromSteps(q, itemId, runId);
  const handedOverFrom =
    move?.from ??
    (runId &&
    placement.previousRunnerId &&
    (yield* slotMovedFromSteps(q, itemId, runId, placement.previousRunnerId))
      ? placement.previousRunnerId
      : undefined);
  return {
    ...placement,
    runId,
    handedOverFrom,
    excludeRunnerIds: move?.exclude,
    needsMoreMemory: move?.needsMoreMemory,
    ...(session ? { session } : {}),
  };
}

function* movedForMemorySteps(q: Q, itemId: string) {
  const restarts = (yield* listWorkItemEventRowsSteps(q, itemId)).filter(
    (event) => event.event === "restart",
  );
  return (
    restarts.at(-1)?.payloadDigest ===
    createHash("sha256").update(OUT_OF_MEMORY_MOVE_BODY).digest("hex")
  );
}
