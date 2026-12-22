import { journal, journalCaught } from "../journal";
import type { TrackerAdapter, TrackerRequestOptions } from "./adapter";
import { isTransient, RunnerSlotsBusyError, RunnerUpgradeWait, UserFacingError } from "../core";
import { LinearRateLimitError } from "./budget";
import { LinearEntityNotFoundError } from "./graphql";
import type { AcceptedLinearEvent } from "./events";

/** Posted before intake so a slow Linear read still meets the 10 second first-activity rule. */
export const FIRST_ACTIVITY_BODY = "Picked up this issue.";

export function sessionCreatedAt(event: Pick<AcceptedLinearEvent, "payload">): number | null {
  const payload = JSON.parse(event.payload) as {
    agentSession?: { createdAt?: string };
    createdAtMs?: number;
  } | null;
  const at = payload?.createdAtMs ?? Date.parse(payload?.agentSession?.createdAt ?? "");
  return Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? at : null;
}

export function utcTime(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

export function acknowledgementBody(createdAt: number | null, now: number): string {
  return createdAt !== null && now - createdAt > 10_000
    ? `${FIRST_ACTIVITY_BODY} Paws got this at ${utcTime(createdAt)}. Linear was slow to answer, so this reply is late. Work continues; there's no need to stop or delegate again.`
    : FIRST_ACTIVITY_BODY;
}

export class LinearIntakePendingError extends Error {}

export class LinearIntakeRefusedError extends Error {
  /** True when intake should stop without posting another activity. */
  readonly quiet: boolean;
  /** True when the message is the session's whole answer, posted as its response. */
  readonly response: boolean;
  readonly journaled: boolean;
  constructor(
    message: string,
    options: { quiet?: boolean; response?: boolean; journaled?: boolean } = {},
  ) {
    super(message);
    this.quiet = options.quiet === true;
    this.response = options.response === true;
    this.journaled = options.journaled === true;
  }
}

function journalRefusal(event: AcceptedLinearEvent, error: LinearIntakeRefusedError): void {
  if (!error.journaled)
    journal(
      `linear intake ${event.issueId ?? "-"} session ${event.sessionId ?? "-"} refused: ${error.message}`,
    );
}

export type IntakeDecision =
  | { outcome: "accepted" }
  | {
      outcome: "refused" | "retry";
      reason: string;
      /** The session already has its next step (a sign-in action), so post no error. */
      quiet?: boolean;
      /** The reason is the session's whole answer: post it as the response, not an error. */
      response?: boolean;
    };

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
    /** The first activity for this event was posted when it arrived, before the queue ran it. */
    acknowledgedOnArrival?: boolean;
    /** False on a retry, so a failure is reported in Linear once, not on every attempt. */
    reportFailure?: boolean;
    /**
     * The session already has an item in flight. A failed follow-up then posts no error, which
     * would end that session in Linear and drop its open question; the queue retries it instead.
     */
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
