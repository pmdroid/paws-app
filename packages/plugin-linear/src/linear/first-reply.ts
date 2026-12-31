// Why: Posted before intake so a slow Linear read still meets the 10 second first-activity rule.
export const FIRST_ACTIVITY_BODY = "Picked up this issue.";

export function utcTime(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

export function acknowledgementBody(createdAt: number | null, now: number): string {
  return createdAt !== null && now - createdAt > 10_000
    ? `${FIRST_ACTIVITY_BODY} Paws got this at ${utcTime(createdAt)}. Linear was slow to answer, so this reply is late. Work continues; there's no need to stop or delegate again.`
    : FIRST_ACTIVITY_BODY;
}
