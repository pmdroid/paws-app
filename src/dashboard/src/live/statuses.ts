import { WORK_ITEM_STATES } from "../../../core";
import { dashboardPath } from "../../../dashboard-links";
import {
  listWorkItemsByStatesSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../../../db";
import { FLOW_RULES } from "../../../issue-flows";
import { itemIssueVmPhasesSteps } from "../../../issue-vm";
import {
  itemDetailedStatusesSteps,
  itemStatusesSteps,
  runStatusesSteps,
  type StatusReads,
} from "../../../item-phase";
import type { WorkStatus, WorkStatusParts } from "../work-status";

type Runs = Exclude<StatusReads["runs"], "all">;
type Plugins = Pick<StatusReads, "titleOf">;
type Viewer = Readonly<{ workspaceId: string; userId: string; admin?: boolean }>;

/* Security: The workflows lie above the dashboard, so the server hands over their words and who may see which run. Without it, a
 * page for one person shows the words of no run. */
export type RunSights = Pick<StatusReads, "words" | "codeHost"> &
  Readonly<{
    seen(q: Q, runs: Parameters<Runs>[1], userId: string): ReturnType<Runs>;
    plugins(workspaceId: string): Promise<Plugins>;
  }>;
type Reader = Readonly<{
  sessionIds?: readonly string[];
  viewer?: Viewer;
  runSights?: RunSights;
}>;

const NO_RUNS: Runs = function* () {
  yield* [];
  return new Map();
};
const NO_WORDS = { words: () => null, codeHost: null } as const;
const SHARED = { flows: FLOW_RULES, path: dashboardPath, vms: itemIssueVmPhasesSteps } as const;

/* Security: Every person of a workspace may see its runners. A page without a person names none. */
const personReads = ({ userId, admin = false }: Viewer) => ({
  ...SHARED,
  ...{ runnerNames: "all" as const, viewer: { userId, admin } },
});

/* Security: The runs whose words this reader may see. */
export const runsFor = ({ sessionIds, viewer, runSights }: Reader): StatusReads["runs"] => {
  if (viewer) return runSights ? (q, runs) => runSights.seen(q, runs, viewer.userId) : NO_RUNS;
  return sessionIds === undefined ? "all" : NO_RUNS;
};

async function readsFor(reader: Reader, visible: readonly WorkItemRecord[]): Promise<StatusReads> {
  const { sessionIds, viewer, runSights } = reader;
  const all = sessionIds === undefined;
  const { words, codeHost } = runSights ?? NO_WORDS;
  const reads = {
    ...{ words, codeHost },
    issues: all ? ("all" as const) : new Set(visible.map(({ key }) => key)),
    accessDetail: all,
    runs: runsFor(reader),
    ...(runSights && viewer ? await runSights.plugins(viewer.workspaceId) : {}),
  };
  if (viewer) return { ...personReads(viewer), ...reads };
  return {
    ...{ ...SHARED, ...reads, viewer: { userId: null, admin: false } },
    ...{ runnerNames: all ? "all" : new Set() },
  };
}

/* Security: `visible` is all work that this person may see. `records` are those of it that the page shows. */
export async function statusesFor(
  store: Db,
  reader: Reader,
  records: readonly WorkItemRecord[],
  visible: readonly WorkItemRecord[],
  now: number,
): Promise<Map<string, WorkStatus>> {
  if (records.length === 0) return new Map();
  const reads = await readsFor(reader, visible);
  const ids = records.map(({ id }) => id);
  const found = await store.run((q) => itemStatusesSteps(q, ids, now, reads));
  /* Why: Only the page of one issue lists its steps. In a list they would be most of the answer. */
  return new Map([...found].map(([id, { steps: _steps, ...status }]) => [id, status]));
}

/* Security: The pieces of work that a page of another one names, already narrowed to those this person may see. */
export type StatusesOf = (
  records: readonly WorkItemRecord[],
) => Promise<ReadonlyMap<string, WorkStatus>>;

export async function detailedStatusesFor(
  store: Db,
  reader: Reader,
  records: readonly WorkItemRecord[],
  visible: readonly WorkItemRecord[],
  now: number,
): Promise<{ statuses: Map<string, WorkStatus>; parts: Map<string, WorkStatusParts> }> {
  const reads = await readsFor(reader, visible);
  const ids = records.map(({ id }) => id);
  const found = await store.run((q) => itemDetailedStatusesSteps(q, ids, now, reads));
  const statuses = new Map<string, WorkStatus>();
  const parts = new Map<string, WorkStatusParts>();
  for (const [id, { detail, steps, rounds, ...status }] of found) {
    statuses.set(id, status);
    parts.set(id, { detail, steps: [...steps], rounds: [...rounds] });
  }
  return { statuses, parts };
}

/* Invariant: Null for a run that this person may not see. */
export function* runStatusSteps(
  q: Q,
  run: string,
  now: number,
  person: Readonly<{ viewer: Viewer; sessionIds: readonly string[] } & Omit<RunSights, "plugins">> &
    Plugins,
): Steps<(WorkStatus & WorkStatusParts) | null> {
  const { viewer, sessionIds, seen, ...plugins } = person;
  const visible = yield* listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, {
    ...{ sessionKeys: sessionIds, unreadable: "skip" },
  });
  const reads: StatusReads = {
    ...{ ...personReads(viewer), ...plugins, accessDetail: false },
    issues: new Set(visible.map(({ key }) => key)),
    runs: (read, runs) => seen(read, runs, viewer.userId),
  };
  const status = (yield* runStatusesSteps(q, [run], now, reads)).get(run);
  return status ? { ...status, steps: [...status.steps], rounds: [...status.rounds] } : null;
}
