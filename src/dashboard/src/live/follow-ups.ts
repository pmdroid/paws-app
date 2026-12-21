import {
  filedIssueOriginsSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  itemFiledIssuesSteps,
  workStartSteps,
  listWorkItemFactsSteps,
  listWorkItemsByStatesSteps,
  type Db,
  type ItemFiledIssue,
  type WorkItemFact,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../../../db";
import { LINEAR_PROVIDER } from "../../../core";
import { dashboardIssuePath } from "../../../dashboard-links";
import type { StatusFiledFrom, StatusFollowUp } from "../contract";
import { pullFactsFor, type PullFacts } from "./pull-facts";
import {
  itemState,
  latestByLinearIssue,
  publicId,
  WORK_ITEM_STATES,
  type LiveStatusOptions,
} from "./provider";

export async function followUpsFor(
  store: Db,
  options: LiveStatusOptions,
  records: readonly WorkItemRecord[],
  pawsHome?: string,
  /** Every work item and its facts, when the caller has already read them all. */
  known?: { all: readonly WorkItemRecord[]; facts: ReadonlyMap<string, WorkItemFact> },
): Promise<{ followUps: StatusFollowUp[]; filedFrom?: StatusFiledFrom }> {
  if (records.length === 0) return { followUps: [] };
  const all =
    known?.all ?? (await store.run((q) => listWorkItemsByStatesSteps(q, WORK_ITEM_STATES)));
  const facts =
    known?.facts ??
    new Map((await store.run(listWorkItemFactsSteps)).map((fact) => [fact.itemId, fact]));
  const visible = (record: WorkItemRecord) =>
    options.sessionIds === undefined ||
    (record.sessionKey !== null && options.sessionIds.includes(record.sessionKey));
  const byIssue = latestByLinearIssue(all, facts);
  const own = new Set(records.map((record) => record.id));
  const rows: ItemFiledIssue[] = [];
  for (const record of records)
    rows.push(...(await store.run((q) => itemFiledIssuesSteps(q, record.id))));
  const native = new Map<string, NativeFollowUp>();
  for (const row of rows)
    if (row.sourceKind === ITEM_DEPENDENCY && !native.has(row.sourceRef)) {
      const found = await store.run(function* (q) {
        const item = yield* getWorkItemSteps(q, row.sourceRef);
        return item && { item, start: yield* workStartSteps(q, item.id) };
      });
      if (found) native.set(row.sourceRef, found);
    }
  const linked = (row: (typeof rows)[number]) =>
    row.sourceKind === ITEM_DEPENDENCY
      ? native.get(row.sourceRef)?.item
      : row.sourceKind === LINEAR_PROVIDER
        ? byIssue.get(row.sourceRef)
        : undefined;
  const shown = rows.flatMap((row) => {
    const item = linked(row);
    return item !== undefined && (row.sourceKind === ITEM_DEPENDENCY || visible(item))
      ? [item]
      : [];
  });
  const pulls = await pullFactsFor(store, shown, pawsHome);
  const seen = new Set<string>();
  const followUps: StatusFollowUp[] = [];
  for (const row of rows.sort((left, right) => left.filedAt - right.filedAt)) {
    const key = `${row.sourceKind}\u0000${row.sourceRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.sourceKind === ITEM_DEPENDENCY) {
      // The work item that filed it is visible, and so is the work it proposed.
      const found = native.get(row.sourceRef);
      if (found)
        followUps.push(nativeFollowUp(found, pulls.get(found.item.id), visible(found.item)));
      continue;
    }
    const item = linked(row);
    if (item !== undefined && !visible(item)) {
      followUps.push({ identifier: publicId(item) });
      continue;
    }
    followUps.push({
      identifier: row.identifier,
      title: row.title,
      url: row.url,
      started: row.started,
      ...(item === undefined
        ? {}
        : { state: itemState(item.state), path: dashboardIssuePath(publicId(item)) }),
      ...pullFor(item === undefined ? undefined : pulls.get(item.id)),
    });
  }
  const originIssue = records[0]!.linearIssueId;
  const origins = await store.run(function* (q) {
    const found =
      originIssue === null ? [] : yield* filedIssueOriginsSteps(q, LINEAR_PROVIDER, originIssue);
    for (const record of records)
      found.push(...(yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, record.id)));
    return found;
  });
  const originId = origins.find((row) => !own.has(row.itemId))?.itemId;
  const filedFrom = all.find((record) => record.id === originId);
  if (filedFrom === undefined) return { followUps };
  return {
    followUps,
    filedFrom: visible(filedFrom)
      ? {
          identifier: publicId(filedFrom),
          title: filedFrom.title?.trim() || publicId(filedFrom),
          path: dashboardIssuePath(publicId(filedFrom)),
        }
      : { identifier: publicId(filedFrom) },
  };
}

type NativeFollowUp = { item: WorkItemRecord; start: WorkStartRecord | null };

/**
 * A follow-up kept in Paws. Until someone starts it, it is proposed: it has no page yet, and the
 * row carries what the Start and Dismiss buttons send.
 */
function nativeFollowUp(
  found: NativeFollowUp,
  pull: PullFacts | undefined,
  /** The viewer can open the follow-up's own page. */
  linkable: boolean,
): StatusFollowUp {
  const { item, start } = found;
  const identifier = publicId(item);
  const title = item.title?.trim() || identifier;
  if (item.state === "proposed")
    return {
      identifier,
      title,
      started: false,
      proposed: { itemId: item.id, version: start?.version ?? 0 },
    };
  const dismissed = item.state === "cancelled" && start !== null && start.startedAt === null;
  return {
    identifier,
    title,
    started: !dismissed,
    ...(dismissed ? { dismissed: true } : { state: itemState(item.state) }),
    ...(linkable && !dismissed ? { path: dashboardIssuePath(identifier) } : {}),
    ...pullFor(pull),
  };
}

function pullFor(facts: PullFacts | undefined): Pick<StatusFollowUp, "pull"> {
  const { number, url, state = "open", ci, size } = facts ?? {};
  if (number === undefined || url === undefined) return {};
  return { pull: { number, url, state, ...(ci ? { ci } : {}), ...(size ? { size } : {}) } };
}
