import { RUNNER_LEASE_GRACE_MS, RUNNER_LEASE_MS } from "./commands";

export type RunnerVersion = readonly [major: number, minor: number, patch: number];

export const PAWS_ALIVE_INTERVAL_MS = 15_000;

export const PAWS_ALIVE_LEASE_SKEW_MS = 2 * PAWS_ALIVE_INTERVAL_MS + RUNNER_LEASE_MS;

export function runnerReleaseAtLeast(
  version: string | null | undefined,
  minimum: RunnerVersion,
): boolean {
  const parts = version
    ?.match(/^(\d+)\.(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number);
  if (!parts || parts.length < 3 || parts.some((part) => !Number.isInteger(part))) return false;
  for (const [index, part] of parts.entries())
    if (part !== minimum[index]) return part > minimum[index]!;
  return true;
}

export function creditedLeaseUntil(input: {
  leaseUntil: number;
  expiresAt: number;
  aliveAt: number;
  now: number;
  budgetMs: number;
  skewMs: number;
}): number {
  const { leaseUntil, expiresAt, aliveAt, now, budgetMs, skewMs } = input;
  if (now <= aliveAt) return leaseUntil;
  if (leaseUntil <= aliveAt - RUNNER_LEASE_GRACE_MS) return leaseUntil;
  if (leaseUntil > aliveAt + skewMs) return leaseUntil;
  const shift = Math.min(Math.max(0, now - aliveAt), Math.max(0, budgetMs));
  if (shift === 0) return leaseUntil;
  return Math.max(leaseUntil, Math.min(expiresAt, leaseUntil + shift));
}

export const RUNNER_AUTHORITY_STOP_MS = RUNNER_LEASE_MS;

export function executionAuthorityUntil(input: {
  renewedAt: number;
  leaseUntil: number;
  expiresAt: number;
  aliveAt: number | null | undefined;
  budgetMs: number | undefined;
}): number {
  const { renewedAt, leaseUntil, expiresAt, aliveAt, budgetMs } = input;
  const plain = leaseUntil + RUNNER_LEASE_GRACE_MS;
  if (aliveAt === null || aliveAt === undefined || budgetMs === undefined || budgetMs <= 0)
    return plain;
  const credited = creditedLeaseUntil({
    leaseUntil,
    expiresAt,
    aliveAt,
    now: aliveAt + budgetMs,
    budgetMs,
    skewMs: PAWS_ALIVE_LEASE_SKEW_MS,
  });
  if (credited <= leaseUntil) return plain;
  return Math.min(renewedAt + budgetMs, expiresAt);
}
