import { LINEAR_PROVIDER, type IssueRef } from "./identity";

/* Why: The prefix Paws gives work that has no issue, as in `PAWS-12`. Paws moves to the next free prefix (`PAWS_2`, `PAWS_3`, …) when a connected source already uses it, so a Paws key never reads like a source key. */
export const PAWS_KEY_PREFIX = "PAWS";

/* Invariant: A key prefix: what comes before the dash. Hoot accepts up to 32 of these characters. */
const PREFIX = /^[A-Z][A-Z0-9_]{0,31}$/;

export const WORK_KEY_FORMAT = /^[A-Z][A-Z0-9_]{0,31}-([1-9][0-9]{0,9})$/;

export const PAWS_KEY_MAX = 2_147_483_647;

export function isWorkKeyPrefix(prefix: string): boolean {
  return PREFIX.test(prefix);
}

export function pawsKey(prefix: string, n: number): string {
  if (!isWorkKeyPrefix(prefix)) throw new Error(`invalid Paws key prefix: ${prefix}`);
  if (!Number.isSafeInteger(n) || n < 1 || n > PAWS_KEY_MAX)
    throw new Error(`Paws key counter out of range: ${n}`);
  return `${prefix}-${n}`;
}

export function* pawsKeyPrefixCandidates(preferred = PAWS_KEY_PREFIX): Generator<string> {
  if (!isWorkKeyPrefix(preferred)) throw new Error(`invalid Paws key prefix: ${preferred}`);
  yield preferred;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    yield `${preferred.slice(0, 32 - suffix.length)}${suffix}`;
  }
}

type IssueFacts = {
  brief?: { closingLine?: string } | null;
  pawsKey?: string | null;
  issue: IssueRef | null;
  linearIdentifier: string | null;
};

export function closesIssue(item: IssueFacts): boolean | string {
  if (item.pawsKey) return false;
  if (item.issue && item.brief?.closingLine) return item.brief.closingLine;
  return item.issue ? item.issue.provider === LINEAR_PROVIDER : item.linearIdentifier !== null;
}

export function pullRequestTitleFor(item: { pawsKey?: string | null }, title: string): string {
  const key = item.pawsKey;
  if (!key) return title;
  const trimmed = title.trim();
  if (new RegExp(`(^|[^A-Z0-9_])${key}($|[^0-9])`).test(trimmed)) return trimmed;
  return trimmed === "" ? key : `${trimmed} (${key})`;
}
