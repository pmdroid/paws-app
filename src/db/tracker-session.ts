import type { Q, Steps } from "./db";

export const SESSION_DONE = ["flow", "pull_request", "ci_green", "settled"] as const;
export type SessionDone = (typeof SESSION_DONE)[number];
export type SessionDoneSettings = { sessionDone: SessionDone; sessionQuietMinutes: number };

/* Invariant: What an item's tracker saved about showing Paws's work there. */
export type TrackerSession = SessionDoneSettings & {
  updates: "quiet" | "standard" | "detailed";
  mirrorQuestions: boolean;
};

export const DEFAULT_TRACKER_SESSION: TrackerSession = {
  updates: "standard",
  mirrorQuestions: true,
  sessionDone: "flow",
  sessionQuietMinutes: 10,
};

export function* itemTrackerSessionSteps(q: Q, itemId: string): Steps<TrackerSession> {
  return q.trackerSession ? yield* q.trackerSession(q, itemId) : DEFAULT_TRACKER_SESSION;
}
