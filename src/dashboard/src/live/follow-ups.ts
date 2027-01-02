import { WORK_ITEM_STATES } from "../../../core";
import {
  filedIssueOriginsSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  itemFiledIssuesSteps,
  trackerIssueOriginsSteps,
  workStartSteps,
  listWorkItemFactsSteps,
  listWorkItemsByStatesSteps,
  type Db,
  type ItemFiledIssue,
  type WorkItemFact,
  type WorkItemRecord,
  itemVisibleWith,
  type WorkStartRecord,
} from "../../../db";
import { dashboardIssuePath } from "../../../dashboard-links";
import { waitingFlowSteps } from "../../../issue-flows";
import type { StatusFiledFrom, StatusFollowUp, StatusItemFlow, WorkStatus } from "../contract";
import type { StatusesOf } from "./statuses";
import { pullFactsFor, type PullFacts } from "./pull-facts";
import { itemState, latestByIssue, publicId, type LiveStatusOptions } from "./provider";

export async function followUpsFor(
  store: Db,
  options: LiveStatusOptions,
  records: readonly WorkItemRecord[],
  pawsHome: string | undefined,
  known: { all: readonly WorkItemRecord[]; facts: ReadonlyMap<string, WorkItemFact> } | undefined,
  statusesOf: StatusesOf,
): Promise<{ followUps: StatusFollowUp[]; filedFrom?: StatusFiledFrom }> {
  if (records.length === 0) return { followUps: [] };
  const all =
    known?.all ??
    (await store.run((q) =>
      listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, { unreadable: "skip" }),
    ));
  const facts =
    known?.facts ??
    new Map((await store.run(listWorkItemFactsSteps)).map((fact) => [fact.itemId, fact]));
  const visible = (record: WorkItemRecord) =>
    options.sessionIds === undefined || itemVisibleWith(record, options.sessionIds);
  const byIssue = latestByIssue(all, facts);
  const own = new Set(records.map((record) => record.id));
  const rows: ItemFiledIssue[] = [];
  for (const record of records)
    rows.push(...(await store.run((q) => itemFiledIssuesSteps(q, record.id))));
  const native = new Map<string, NativeFollowUp>();
  for (const row of rows)
    if (row.sourceKind === ITEM_DEPENDENCY && !native.has(row.sourceRef)) {
      const found = await store.run(function* (q) {
        const item = yield* getWorkItemSteps(q, row.sourceRef);
        if (!item) return null;
        const waits = yield* waitingFlowSteps(q, item.id);
        return { item, start: yield* workStartSteps(q, item.id), ...waits };
      });
      if (found && visible(found.item)) native.set(row.sourceRef, found);
    }
  const linked = (row: (typeof rows)[number]) =>
    row.sourceKind === ITEM_DEPENDENCY
      ? native.get(row.sourceRef)?.item
      : byIssue.get(row.sourceRef);
  const shown = rows.flatMap((row) => {
    const item = linked(row);
    return item !== undefined && visible(item) ? [item] : [];
  });
  const pulls = await pullFactsFor(store, shown, pawsHome);
  const statuses = await statusesOf(shown);
  const seen = new Set<string>();
  const followUps: StatusFollowUp[] = [];
  for (const row of rows.sort((left, right) => left.filedAt - right.filedAt)) {
    const key = `${row.sourceKind}\u0000${row.sourceRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.sourceKind === ITEM_DEPENDENCY) {
      const found = native.get(row.sourceRef);
      if (found)
        followUps.push(
          nativeFollowUp(found, pulls.get(found.item.id), statuses.get(found.item.id)!),
        );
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
        : {
            ...{ state: itemState(item.state), status: statuses.get(item.id)! },
            path: dashboardIssuePath(publicId(item)),
          }),
      ...pullFor(item === undefined ? undefined : pulls.get(item.id)),
    });
  }
  const originIssue = records[0]!.linearIssueId;
  const origins = await store.run(function* (q) {
    const found = originIssue === null ? [] : yield* trackerIssueOriginsSteps(q, originIssue);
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

type NativeFollowUp = {
  item: WorkItemRecord;
  start: WorkStartRecord | null;
  flow?: StatusItemFlow;
};

/* Invariant: A follow-up kept in Paws. Until someone starts it, it is proposed: it has no page yet, and the row carries what the Start and Dismiss buttons send. */
function nativeFollowUp(
  found: NativeFollowUp,
  pull: PullFacts | undefined,
  status: WorkStatus,
): StatusFollowUp {
  const { item, start, flow } = found;
  const identifier = publicId(item);
  const title = item.title?.trim() || identifier;
  if (item.state === "proposed")
    return {
      identifier,
      title,
      started: false,
      proposed: { itemId: item.id, version: start?.version ?? 0, ...(flow && { flow }) },
    };
  const dismissed = item.state === "cancelled" && start !== null && start.startedAt === null;
  return {
    identifier,
    title,
    started: !dismissed,
    ...(dismissed ? { dismissed: true } : { state: itemState(item.state), status }),
    ...(!dismissed ? { path: dashboardIssuePath(identifier) } : {}),
    ...pullFor(pull),
  };
}

function pullFor(facts: PullFacts | undefined): Pick<StatusFollowUp, "pull"> {
  const { number, url, state = "open", ci, size } = facts ?? {};
  if (number === undefined || url === undefined) return {};
  return { pull: { number, url, state, ...(ci ? { ci } : {}), ...(size ? { size } : {}) } };
}
