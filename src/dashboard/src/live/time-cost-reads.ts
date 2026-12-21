import { issueVmHourlyUsd } from "../../../issue-vm";
import {
  listItemAgentUsageSteps,
  listItemInfraCostsSteps,
  listItemIssueVmRuntimeSteps,
  listWorkItemEventRowsForItemsSteps,
  type Db,
  type WorkItemFact,
  type WorkItemRecord,
} from "../../../db";
import type { StatusTimeCost } from "../contract";
import { timeCostFor, type TimeCostSubject, type VmRate } from "./time-costs";

/** Enough rows for any item's whole history, so its intervals start at its creation. */
const HISTORY_LIMIT = 100_000;

/** Paws prices exe.dev and Boat VMs, as the daily ledger does; a host VM is runner time. */
export const issueVmRate: VmRate = (vm, interval) => {
  if (vm.provider !== "exe-dev" && vm.provider !== "boat") return null;
  return interval.hourlyUsd ?? issueVmHourlyUsd({ ...vm, provider: vm.provider });
};

/** The item's readable key: its Paws key, issue key or Linear identifier, else its id. */
const publicKey = (record: WorkItemRecord) => record.key.trim() || record.id;

/**
 * The time and cost model for one issue: `current` and its earlier sessions in `records`,
 * plus the visible items delegated with `current`. Every record passed in is already
 * authorized for the reader; reads are keyed by work item id only.
 */
export async function readIssueTimeCost(
  store: Db,
  input: {
    current: WorkItemRecord;
    records: readonly WorkItemRecord[];
    visible: readonly WorkItemRecord[];
    facts: ReadonlyMap<string, WorkItemFact>;
    now: number;
  },
): Promise<StatusTimeCost> {
  const { current, records, visible, facts, now } = input;
  const key = publicKey(current);
  const siblings = visible.filter(
    (record) => record.delegationId === current.delegationId && publicKey(record) !== key,
  );
  const scoped = [
    { record: current, role: "issue" as const },
    ...records
      .filter((record) => record.id !== current.id)
      .map((record) => ({ record, role: "earlier" as const })),
    ...siblings.map((record) => ({ record, role: "sibling" as const })),
  ].filter(
    ({ record }, index, all) => all.findIndex((entry) => entry.record.id === record.id) === index,
  );
  const ids = scoped.map(({ record }) => record.id);
  const createdAt = (record: WorkItemRecord) => facts.get(record.id)?.createdAt ?? now;
  const fromDay = new Date(Math.min(...scoped.map(({ record }) => createdAt(record))))
    .toISOString()
    .slice(0, 10);
  const { events, agent, vms, ledger } = await store.run(function* (q) {
    return {
      events: yield* listWorkItemEventRowsForItemsSteps(q, ids, HISTORY_LIMIT),
      agent: yield* listItemAgentUsageSteps(q, ids),
      vms: yield* listItemIssueVmRuntimeSteps(q, ids),
      ledger: yield* listItemInfraCostsSteps(q, ids, fromDay),
    };
  });
  const subjects: TimeCostSubject[] = scoped.map(({ record, role }) => ({
    workItemId: record.id,
    role,
    key: publicKey(record),
    title: record.title,
    state: record.state,
    createdAt: createdAt(record),
    events: events.get(record.id) ?? [],
  }));
  return timeCostFor(
    subjects,
    { agent, vms, ledger: ledger.rows, ledgerDays: ledger.days },
    now,
    issueVmRate,
  );
}
