export const REDELEGATION_CHECK_DELAY_MS = 60_000;
const NEW_SESSION_MARGIN_MS = 60_000;

/* Invariant: The mark of a session that Paws opened or took over itself, so what Linear reports about it is no new start. */
export const assignedSessionKey = (sessionId: string) => `assigned-session:${sessionId}`;

/* Why: The mark of an issue that a person started from Paws. It needs no delegation in Linear. */
export const startedFromPawsKey = (issueId: string) => `started-from-paws:${issueId}`;

export function reusedSession(createdAt: number, delegatedAt: number) {
  return createdAt <= delegatedAt - NEW_SESSION_MARGIN_MS;
}
