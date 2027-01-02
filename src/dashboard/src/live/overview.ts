import { mergeWaitsSteps } from "../../../db";
import {
  isNativeWorkItem,
  itemRepositoryNamesSteps,
  itemWorkRunsSteps,
  itemActivityFactsForItemsSteps,
  listCiRerunsForItemsSteps,
  listCloseoutProgressStatesSteps,
  listConfirmedMergeShasSteps,
  listItemHoldsSteps,
  listItemPullRequestsSteps,
  listLastWorkItemEventTimesSteps,
  listMergeJobsForItemsSteps,
  listMergeQueuesSteps,
  listOpenQuestionsSteps,
  listQueuePositions,
  type Db,
  listRunsForItemsSteps,
  listTaskBlockersOfSteps,
  listVisualReviewsForItemsSteps,
  listWorkItemEventRowsForItemsSteps,
  pullAndEndMessagesSteps,
  runnerWorkActiveForRunsSteps,
  usagePausesSteps,
  type CloseoutProgressState,
  type ItemHold,
  type Job,
  type OutboxRow,
  type Q,
  type QueuePosition,
  type StoredRun,
  type WorkItemFact,
  type WorkItemRecord,
} from "../../../db";
import type {
  InboxEventKind,
  OverviewIssue,
  OverviewResponse,
  StatusCurrentPhase,
  StatusMergeQueue,
} from "../contract";
import { overviewQuestion } from "../contract";
import { currentPhasesFor } from "./phases";
import { statusesFor } from "./statuses";
import {
  blockersFrom,
  dependencyRefs,
  closeoutState,
  doingFrom,
  heldOf,
  HISTORY_LIMIT,
  historyFrom,
  itemProject,
  itemState,
  latestByDependencyRef,
  listedRecords,
  mergePlaces,
  mergeStatusesSteps,
  mergedTimesFor,
  publicId,
  pullRequest,
  questionLine,
  questionsFor,
  queueOf,
  outboxForRecords,
  iso,
  readPushOutages,
  runState,
  textOr,
  agentName,
  usagePauseOf,
  visibleRecordsWithFacts,
  visualReviewRounds,
  type LiveStatusOptions,
} from "./provider";

const FINISHED_ITEM_STATES: ReadonlySet<string> = new Set(["merged", "completed", "cancelled"]);
export const OVERVIEW_RECENTLY_FINISHED = 5;

export async function readOverview(
  store: Db,
  options: LiveStatusOptions,
): Promise<OverviewResponse> {
  const now = options.now?.() ?? new Date();
  const nowMs = now.getTime();
  const generatedAt = now.toISOString();
  const { visible, facts } = await visibleRecordsWithFacts(store, options);
  const scope = options.sessionIds === undefined ? undefined : visible.map((record) => record.id);
  const changed = await store.run((q) => listLastWorkItemEventTimesSteps(q, scope));
  const listed = await listedRecords(store, visible, facts, nowMs, changed, {
    allNativeFinished: false,
  });
  const rows = await outboxForRecords(store, listed);
  const openQuestions = await store.run(listOpenQuestionsSteps);
  const questions = (await questionsFor(store, listed, () => null, openQuestions)).map(
    overviewQuestion,
  );
  const asked = new Set(questions.map((question) => question.itemId));
  const finished = new Set(
    listed
      .filter((record) => FINISHED_ITEM_STATES.has(record.state))
      .sort((left, right) => (changed.get(right.id) ?? 0) - (changed.get(left.id) ?? 0))
      .slice(0, OVERVIEW_RECENTLY_FINISHED),
  );
  const shown = listed.filter(
    (record) =>
      !FINISHED_ITEM_STATES.has(record.state) ||
      asked.has(publicId(record)) ||
      finished.has(record),
  );
  const places = mergePlaces(await store.run((q) => listMergeQueuesSteps(q)), visible);
  const firstQuestion = new Map<string, string>();
  for (const question of openQuestions)
    if (!firstQuestion.has(question.itemId))
      firstQuestion.set(question.itemId, questionLine(question.body));
  const storedRuns = new Map<string, StoredRun[]>();
  const shownIds = shown.map((record) => record.id);
  for (const run of await store.run((q) => listRunsForItemsSteps(q, shownIds)))
    storedRuns.set(run.itemId, [...(storedRuns.get(run.itemId) ?? []), run]);
  const itemsByRef = latestByDependencyRef(visible, facts);
  const jobs = await store.run((q) => listMergeJobsForItemsSteps(q, shownIds));
  const reads = await store.run((q) => overviewReadsSteps(q, shown, itemsByRef, nowMs, jobs));
  const context: IssueContext = {
    reads,
    options,
    nowMs,
    generatedAt,
    facts,
    rows,
    changed,
    jobs,
    progress: await store.run(listCloseoutProgressStatesSteps),
    queue: new Map((await listQueuePositions(store)).map((entry) => [entry.itemId, entry])),
    places,
    holds: new Map(
      (await store.run((q) => listItemHoldsSteps(q))).map((hold) => [hold.itemId, hold]),
    ),
    firstQuestion,
    storedRuns,
  };
  const phases = await currentPhasesFor(store, shown, options.sessionIds, nowMs);
  const statuses = await statusesFor(store, options, shown, visible, nowMs);
  const issues = shown.map((record) => ({
    ...overviewIssue(record, context, phases.get(record.id)),
    status: statuses.get(record.id)!,
  }));
  return {
    source: "live",
    generatedAt,
    issues,
    questions,
    mergedTimes: (await mergedTimesFor(store, visible, facts, nowMs, changed)).mergedTimes ?? null,
    trackerAlerts: await readTrackerAlerts(options),
    pushOutages: (await readPushOutages(store, options)).pushOutages ?? [],
    mergeQueueCount: issues.filter((item) => item.state === "merge_queue").length,
  };
}

async function readTrackerAlerts({ viewer, trackerAlerts }: LiveStatusOptions) {
  const alerts = viewer && trackerAlerts ? await trackerAlerts(viewer.workspaceId) : [];
  return alerts.map(({ lastOkAt, ...alert }) => ({
    ...alert,
    lastOkAt: lastOkAt === null ? null : iso(lastOkAt),
  }));
}

export function emptyOverview(): OverviewResponse {
  return {
    source: "live",
    generatedAt: new Date().toISOString(),
    issues: [],
    questions: [],
    mergedTimes: null,
    trackerAlerts: [],
    pushOutages: [],
    mergeQueueCount: 0,
  };
}

type OverviewReads =
  ReturnType<typeof overviewReadsSteps> extends Generator<unknown, infer T> ? T : never;

function* overviewReadsSteps(
  q: Q,
  records: readonly WorkItemRecord[],
  itemsByRef: ReadonlyMap<string, WorkItemRecord>,
  now: number,
  jobs: readonly Job[],
) {
  const ids = records.map((record) => record.id);
  const works = yield* itemWorkRunsSteps(q, records);
  const edges = yield* listTaskBlockersOfSteps(q, records.flatMap(dependencyRefs));
  const blockers = [...edges.values()].flat().flatMap((issue) => itemsByRef.get(issue)?.id ?? []);
  const waits = yield* mergeWaitsSteps(
    q,
    records.map((row) => row.id),
  );
  return {
    works,
    agentName: (agent: string) => agentName(q, agent),
    waits,
    mergeStatuses: yield* mergeStatusesSteps(q, records, jobs, waits),
    pauses: yield* usagePausesSteps(
      q,
      [...works.values()].flatMap((runId) => runId ?? []),
    ),
    reviews: yield* listVisualReviewsForItemsSteps(q, ids),
    edges,
    items: itemsByRef,
    names: yield* itemRepositoryNamesSteps(q, ids),
    merges: yield* listConfirmedMergeShasSteps(q, blockers),
    events: yield* listWorkItemEventRowsForItemsSteps(q, ids, HISTORY_LIMIT),
    reruns: yield* listCiRerunsForItemsSteps(q, ids),
    activity: yield* itemActivityFactsForItemsSteps(q, records, now),
    pulls: new Map((yield* listItemPullRequestsSteps(q, ids)).map((row) => [row.itemId, row])),
    said: Map.groupBy(yield* pullAndEndMessagesSteps(q, ids), (row) => row.itemId),
    active: yield* runnerWorkActiveForRunsSteps(
      q,
      records.flatMap((record) => (record.state === "running" ? (works.get(record.id) ?? []) : [])),
    ),
  };
}

type IssueContext = {
  reads: OverviewReads;
  options: LiveStatusOptions;
  nowMs: number;
  generatedAt: string;
  facts: ReadonlyMap<string, WorkItemFact>;
  rows: readonly OutboxRow[];
  changed: ReadonlyMap<string, number>;
  jobs: readonly Job[];
  progress: readonly CloseoutProgressState[];
  queue: ReadonlyMap<string, QueuePosition>;
  places: ReadonlyMap<string, StatusMergeQueue>;
  holds: ReadonlyMap<string, ItemHold>;
  firstQuestion: ReadonlyMap<string, string>;
  storedRuns: ReadonlyMap<string, readonly StoredRun[]>;
};

const ENDS: Readonly<Record<string, readonly [InboxEventKind, string]>> = {
  merged: ["merged", "Merged"],
  completed: ["completed", "Completed"],
  cancelled: ["closed", "Closed"],
};

const speaksOfEnd = ({ about }: { about: string | null }) =>
  about === "merged" || about === "closed";

/* Invariant: How the work ended, or else its announced pull request. The kind and the id stay the same until the next event,
 * so a ready pull request or a fix round on it is no news. */
function inboxEvent(
  record: WorkItemRecord,
  { said, pulls, events }: OverviewReads,
  lastChange: number,
): OverviewIssue["inbox"] {
  const rows = said.get(record.id) ?? [];
  const pull = pulls.get(record.id);
  const end = ENDS[record.state];
  if (end) {
    const [kind, plain] = end;
    const moved = (events.get(record.id) ?? []).findLast(({ toState }) => toState === record.state);
    const at = moved?.at ?? lastChange;
    const words = rows.findLast((row) => speaksOfEnd(row) && row.at >= at);
    const text = kind === "completed" && !pull ? `${plain} without a pull request` : plain;
    return { kind, id: record.id, at: iso(at), text: words?.text ?? text };
  }
  const opened = rows.find((row) => !speaksOfEnd(row));
  if (!pull || !opened) return undefined;
  const { pullNumber } = pull;
  const text = `Pull request #${pullNumber} is open`;
  return { kind: "pull", id: String(pullNumber), at: iso(opened.at), text };
}

function overviewIssue(
  record: WorkItemRecord,
  context: IssueContext,
  currentPhase: StatusCurrentPhase | undefined,
): Omit<OverviewIssue, "status"> {
  const { reads, nowMs } = context;
  const id = publicId(record);
  const work = reads.works.get(record.id) ?? "";
  const current = context.storedRuns.get(record.id)?.find((run) => run.id === work);
  const paused = reads.pauses.get(work);
  const pause = paused ? usagePauseOf(reads, paused, context.generatedAt) : null;
  const reviews = reads.reviews.get(record.id) ?? [];
  const last = reviews.at(-1);
  const place =
    record.state === "merge_queue" || record.state === "verifying"
      ? context.places.get(record.id)
      : undefined;
  const mergeDetail = record.state === "merge_queue" ? reads.waits.get(record.id)?.line : null;
  const blockers = blockersFrom(reads, record);
  const lastChange =
    context.changed.get(record.id) ?? context.facts.get(record.id)?.createdAt ?? nowMs;
  const inbox = inboxEvent(record, reads, lastChange);
  const held = heldOf(record, context.holds);
  const history = historyFrom(
    record,
    context.facts,
    nowMs,
    reads.events.get(record.id) ?? [],
    reads.reruns.get(record.id) ?? [],
  );
  const active = reads.active.get(work);
  const doing = doingFrom(
    record,
    {
      hold: context.holds.get(record.id),
      question: context.firstQuestion.get(record.id) ?? null,
      lastChange,
      now: nowMs,
    },
    reads.activity.get(record.id)!,
    record.state === "running" && active !== undefined ? (active ? "agent" : "preparing") : null,
    currentPhase,
  );
  return {
    id,
    title: textOr(record.title, id),
    ...(inbox ? { inbox } : {}),
    repository: reads.names.get(record.id) ?? place?.repository,
    ...(["paused", "running", "queued", "verifying"].includes(record.state) ||
    (record.state === "failed" && isNativeWorkItem(record) && record.archivedAt === null)
      ? { workItemId: record.id, version: record.version }
      : {}),
    state: itemState(record.state),
    ...(record.state === "paused" || record.state === "failed" ? { workState: record.state } : {}),
    project: itemProject(context.facts.get(record.id)),
    blockers,
    pr: pullRequest(record, context.rows, context.options.project?.repo),
    ...queueOf(record, context.queue),
    ...(place ? { mergeQueue: place } : {}),
    ...(mergeDetail ? { mergeDetail } : {}),
    ...reads.mergeStatuses.get(record.id),
    ...held,
    ...history,
    ...doing,
    ...(currentPhase ? { currentPhase } : {}),
    ...(last
      ? {
          visualReviews: [
            { round: visualReviewRounds(reviews).at(-1)!, state: last.outcome ?? "waiting" },
          ],
        }
      : {}),
    run: current
      ? { state: runState(record, current.status), ...(pause ? { usagePause: pause } : {}) }
      : null,
    verdict: closeoutState(record, context.rows, context.jobs, context.progress),
  };
}
