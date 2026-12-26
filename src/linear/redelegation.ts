export const REDELEGATION_CHECK_DELAY_MS = 60_000;
const NEW_SESSION_MARGIN_MS = 60_000;

export function reusedSession(createdAt: number, delegatedAt: number) {
  return createdAt <= delegatedAt - NEW_SESSION_MARGIN_MS;
}
