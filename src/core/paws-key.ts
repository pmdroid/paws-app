import { LINEAR_PROVIDER, type IssueRef } from "./identity";

/**
 * The prefix Paws gives work that has no issue, as in `PAWS-12`. Paws moves to the next free
 * prefix (`PAWS_2`, `PAWS_3`, …) when a connected source already uses it, so a Paws key never
 * reads like a source key.
 */
export const PAWS_KEY_PREFIX = "PAWS";

/** A key prefix: what comes before the dash. Hoot accepts up to 32 of these characters. */
const PREFIX = /^[A-Z][A-Z0-9_]{0,31}$/;

/**
 * The key format the Hoot integration accepts, `PREFIX-<n>` with n from 1; the same pattern as
 * `src/server/hoot-integration.ts`, which also caps n at {@link PAWS_KEY_MAX}.
 */
export const WORK_KEY_FORMAT = /^[A-Z][A-Z0-9_]{0,31}-([1-9][0-9]{0,9})$/;

/** The largest key number Hoot accepts, so every Paws key is one Hoot can name. */
export const PAWS_KEY_MAX = 2_147_483_647;

export function isWorkKeyPrefix(prefix: string): boolean {
  return PREFIX.test(prefix);
}

/** `PAWS-12` from the prefix and the counter value. */
export function pawsKey(prefix: string, n: number): string {
  if (!isWorkKeyPrefix(prefix)) throw new Error(`invalid Paws key prefix: ${prefix}`);
  if (!Number.isSafeInteger(n) || n < 1 || n > PAWS_KEY_MAX)
    throw new Error(`Paws key counter out of range: ${n}`);
  return `${prefix}-${n}`;
}

/** What comes before the last dash of a key, or `null` for a key without one. */
export function workKeyPrefix(key: string): string | null {
  const dash = key.lastIndexOf("-");
  return dash > 0 ? key.slice(0, dash) : null;
}

/**
 * The prefixes Paws may use, in order: the preferred one, then `<preferred>_2`, `<preferred>_3`
 * and so on, each kept within the prefix format.
 */
export function* pawsKeyPrefixCandidates(preferred = PAWS_KEY_PREFIX): Generator<string> {
  if (!isWorkKeyPrefix(preferred)) throw new Error(`invalid Paws key prefix: ${preferred}`);
  yield preferred;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    yield `${preferred.slice(0, 32 - suffix.length)}${suffix}`;
  }
}

/** The fields that decide what a pull request says about the work's issue. */
type IssueFacts = {
  pawsKey?: string | null;
  issue: IssueRef | null;
  linearIdentifier: string | null;
};

/**
 * Whether the pull request carries the line that closes the item's issue. Only work from Linear
 * does: Linear closes the issue on `Fixes <key>`. Work with a Paws key has no issue to close.
 */
export function closesIssue(item: IssueFacts): boolean {
  if (item.pawsKey) return false;
  return item.issue ? item.issue.provider === LINEAR_PROVIDER : item.linearIdentifier !== null;
}

/**
 * The pull request title for an item. Work with a Paws key names its key at the end, as in
 * `Sort widgets by colour (PAWS-12)`, since its pull request has no closing line to find it by.
 * Other work keeps the title as written.
 */
export function pullRequestTitleFor(item: { pawsKey?: string | null }, title: string): string {
  const key = item.pawsKey;
  if (!key) return title;
  const trimmed = title.trim();
  if (new RegExp(`(^|[^A-Z0-9_])${key}($|[^0-9])`).test(trimmed)) return trimmed;
  return trimmed === "" ? key : `${trimmed} (${key})`;
}
