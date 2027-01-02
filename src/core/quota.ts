export function usageLimitCause(resetsAt: number | null): string {
  return resetsAt === null
    ? "usage limit reached."
    : `usage limit reached; resets ${new Date(resetsAt).toISOString()}.`;
}

export const USAGE_LIMIT_RETRY_MS = 15 * 60_000;

export function usageLimitNotice(agent: string, resetsAt: number): string {
  const time = new Date(resetsAt).toUTCString();
  return `Waiting for ${agent}: its usage limit is reached until ${time.slice(0, 3)} ${Number(time.slice(5, 7))} ${time.slice(8, 11)} ${time.slice(17, 22)} UTC. Paws continues on its own when the quota is free again.`;
}
