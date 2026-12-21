import { like, or, sql } from "drizzle-orm";
import { PAWS_KEY_PREFIX, pawsKey, pawsKeyPrefixCandidates } from "../core";
import type { Q, Steps } from "./db";

/** How many prefixes Paws tries before it gives up finding one no source uses. */
const PREFIX_ATTEMPTS = 100;

/** `LIKE` pattern for keys that start with `<prefix>-`; `_` in a prefix is literal. */
function keysWithPrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, (char) => `\\${char}`)}-%`;
}

/** Whether work that came from a source already has a key with this prefix. */
export function* sourceUsesKeyPrefixSteps(q: Q, prefix: string): Steps<boolean> {
  const { workItem } = q.t;
  const pattern = keysWithPrefix(prefix);
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(or(like(workItem.issueKey, pattern), like(workItem.linearIdentifier, pattern)))
      .limit(1),
  );
  return row !== undefined;
}

/**
 * A new Paws key for work that has no issue, such as `PAWS-12`. The prefix is the first of
 * `PAWS`, `PAWS_2`, … that no sourced work item uses, so a Paws key never equals a source key.
 * The counter is one row per prefix, bumped in the same statement that reads it, so two items
 * started at the same moment get different keys.
 */
export function* mintPawsKeySteps(q: Q, preferred = PAWS_KEY_PREFIX): Steps<string> {
  const { pawsKeyCounter } = q.t;
  let attempts = 0;
  for (const prefix of pawsKeyPrefixCandidates(preferred)) {
    if (++attempts > PREFIX_ATTEMPTS) break;
    if (yield* sourceUsesKeyPrefixSteps(q, prefix)) continue;
    const row = yield* q.one(
      q.orm
        .insert(pawsKeyCounter)
        .values({ prefix, last: 1 })
        .onConflictDoUpdate({
          target: pawsKeyCounter.prefix,
          set: { last: sql`${pawsKeyCounter.last} + 1` },
        })
        .returning({ last: pawsKeyCounter.last }),
    );
    if (!row) throw new Error("minting a Paws key returned no counter");
    return pawsKey(prefix, row.last);
  }
  throw new Error(`no free Paws key prefix after ${PREFIX_ATTEMPTS} tries`);
}

/**
 * The key and branch columns of a new work item that has no issue: a fresh Paws key and the
 * branch `paws/<key>` in lower case, as a Linear item's branch is `paws/<identifier>`.
 */
export function* nativeWorkItemKeySteps(
  q: Q,
  preferred = PAWS_KEY_PREFIX,
): Steps<{ pawsKey: string; branchName: string }> {
  const key = yield* mintPawsKeySteps(q, preferred);
  return { pawsKey: key, branchName: `paws/${key.toLowerCase()}` };
}
