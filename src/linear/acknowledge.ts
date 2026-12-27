import { journal, journalCaught } from "../journal";
import {
  acknowledgementBody,
  sessionCreatedAt,
  type TrackerAdapter,
  type TrackerRequestOptions,
  LinearRateLimitError,
  LinearEntityNotFoundError,
  type AcceptedLinearEvent,
} from "../../packages/plugin-linear/src/linear";
import {
  isTransient,
  LinearIntakeRefusedError,
  RunnerSlotsBusyError,
  RunnerUpgradeWait,
  UserFacingError,
} from "../core";

export class LinearIntakePendingError extends Error {}

function journalRefusal(event: AcceptedLinearEvent, error: LinearIntakeRefusedError): void {
  if (!error.journaled)
    journal(
      `linear intake ${event.issueId ?? "-"} session ${event.sessionId ?? "-"} refused: ${error.message}`,
    );
}

export function linearReadRetry(error: unknown): { outcome: "retry"; reason: string } {
  if (error instanceof LinearRateLimitError || error instanceof LinearEntityNotFoundError)
    throw error;
  const message = error instanceof Error ? error.message : "read failed";
  return {
    outcome: "retry",
    reason: `Paws could not read this issue from Linear (${message}). It will try again automatically.`,
  };
}

export class LinearIssueClosedError extends UserFacingError {
  constructor(identifier: string) {
    super(`${identifier} is closed, so Paws won't start work on it. Reopen the issue to continue.`);
  }
}

export async function acknowledgeNewSession(
  tracker: TrackerAdapter,
  event: AcceptedLinearEvent,
  followUp?: (event: AcceptedLinearEvent) => Promise<void | boolean>,
  initialRequest?: TrackerRequestOptions,
  options: {
    acknowledged?: Set<string>;
    signal?: AbortSignal;
    now?: () => number;
    acknowledgedOnArrival?: boolean;
    reportFailure?: boolean;
    sessionBusy?: (sessionId: string) => Promise<boolean>;
  } = {},
): Promise<void | boolean> {
  options.signal?.throwIfAborted();
  if (event.signal === "stop") {
    return followUp?.(event);
  }
  if (event.action !== "created" && event.action !== "prompted") return;
  const first =
    event.action === "created" &&
    event.sessionId !== null &&
    !options.acknowledged?.has(event.sessionId);
  if (first && event.sessionId !== null) {
    initialRequest?.signal?.throwIfAborted();
    try {
      await tracker.postProgress(
        {
          sessionId: event.sessionId,
          kind: "thought",
          body: acknowledgementBody(sessionCreatedAt(event), (options.now ?? Date.now)()),
        },
        initialRequest,
      );
    } catch (error) {
      if (!(error instanceof LinearIntakeRefusedError && error.quiet)) throw error;
      journalRefusal(event, error);
      return false;
    }
    options.acknowledged?.add(event.sessionId);
    initialRequest?.signal?.throwIfAborted();
  }
  if (followUp === undefined) return;
  try {
    const accepted = await followUp(event);
    options.signal?.throwIfAborted();
    return accepted;
  } catch (error) {
    if (options.signal?.aborted) throw error;

    if (error instanceof LinearIntakeRefusedError) {
      journalRefusal(event, error);
      if (
        !error.quiet &&
        event.action === "created" &&
        event.sessionId !== null &&
        (first || options.acknowledgedOnArrival === true || options.reportFailure === false)
      )
        await tracker.postProgress(
          error.response
            ? { sessionId: event.sessionId, kind: "response", body: error.message }
            : {
                sessionId: event.sessionId,
                kind: "error",
                body: `Paws did not start this work. ${error.message}`,
              },
          { signal: options.signal },
        );
      return false;
    }
    if (error instanceof LinearIssueClosedError && event.sessionId !== null) {
      await tracker.postProgress(
        { sessionId: event.sessionId, kind: "error", body: error.message },
        { signal: options.signal },
      );

      journalCaught(error, "acknowledge.acknowledgeNewSession.followUp", null);
      return false;
    }
    const waiting =
      error instanceof LinearIntakePendingError ||
      error instanceof RunnerSlotsBusyError ||
      error instanceof RunnerUpgradeWait;

    if (
      event.sessionId !== null &&
      options.reportFailure !== false &&
      !isTransient(error) &&
      !(error instanceof UserFacingError && error.reported) &&
      (waiting || (await options.sessionBusy?.(event.sessionId)) !== true)
    ) {
      try {
        await tracker.postProgress(
          {
            sessionId: event.sessionId,
            kind: waiting ? "thought" : "error",
            body: waiting
              ? error.message
              : error instanceof UserFacingError
                ? `Paws could not start work on this issue: ${error.message}`
                : "Paws could not start work on this issue. Please retry.",
          },
          { signal: options.signal },
        );
      } catch (caughtError1) {
        journalCaught(caughtError1, "acknowledge.acknowledgeNewSession.postProgress", null);
      }
    }
    throw error;
  }
}
