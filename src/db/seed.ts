import { workAtPlace, type Checkpoint, type StageLimits } from "../core";
import type { Db, Q } from "./db";
import {
  applyWorkItemEventSteps,
  configureWorkItemSteps,
  getWorkItemSteps,
  saveCheckpointSteps,
  setCurrentRunSteps,
  type WorkItemRecord,
} from "./items";
import { insertRunSteps, type StoredRun } from "./runs";
import { holdTurnSteps } from "./turn-executions";
import { addWorkflowRunSteps } from "./workflows";

type QueuedItemInput = {
  id?: string;
  now?: number;
  title?: string;
  teamName?: string;
  branchName?: string;
  sessionKey?: string;
  maxAwakeMs?: number;
  limits?: Partial<StageLimits>;
};

function* configureQueuedItemSteps(q: Q, id: string, input: QueuedItemInput) {
  yield* configureWorkItemSteps(q, id, {
    sessionKey: input.sessionKey ?? "session",
    maxAwakeMs: input.maxAwakeMs,
    ...(input.limits ? { limits: input.limits } : {}),
  });
  const item = yield* getWorkItemSteps(q, id);
  if (item === null) throw new Error(`failed to insert ${id}`);
  return item;
}

const step = (use: string, takes: Record<string, string>) => ({
  use,
  with: {},
  takes,
  optional: false,
});
/* Invariant: The workflow that is part of Paws, which a test compares. */
const FLOW = {
  title: "Normal issue",
  trigger: [{ use: "paws/issue", with: {} }],
  steps: {
    implement: step("paws/implement", { plan: "trigger" }),
    closeout: step("paws/closeout", { change: "implement" }),
    pr: step("paws/pull-request", { passed: "closeout" }),
    merge: step("paws/merge", { pull: "pr" }),
  },
  repositories: [],
};

/* Why: Work that started has a run, in the workspace there is or in one of its own. `done` steps are behind it. */
export function* insertStartedRunSteps(q: Q, itemId: string, now: number, done = 0) {
  const { workspace } = q.t;
  const only = yield* q.one(q.orm.select({ id: workspace.id }).from(workspace).limit(1));
  const workspaceId = only?.id ?? "seed";
  if (!only)
    yield* q.exec(
      q.orm.insert(workspace).values({ id: workspaceId, name: "Seed", createdAt: now }),
    );
  yield* addWorkflowRunSteps(
    q,
    {
      workspaceId,
      workflow: "paws/issue-to-merge",
      team: null,
      subject: `paws:${itemId}`,
      version: 1,
      trigger: "paws/issue",
      definition: FLOW,
      commit: null,
      input: { title: "Work item", text: "", repository: "" },
      content: "seed",
      itemId,
      why: "shipped",
    },
    Object.fromEntries(
      Object.keys(FLOW.steps).map((name, index) => [
        name,
        { state: index < done ? "done" : index === done ? "running" : "open" },
      ]),
    ),
    Math.max(0, now),
  );
}

export async function insertQueuedItem(
  db: Db,
  input: QueuedItemInput = {},
): Promise<WorkItemRecord> {
  const id = input.id ?? "item-1";
  const row = {
    id,
    delegationId: `epic-${id}`,
    linearIssueId: `lin-item-${id}`,
    linearIdentifier: id,
    title: input.title ?? "Work item",
    teamName: input.teamName,
    branchName: input.branchName ?? `paws/${id}`,
    createdAt: input.now ?? 0,
  };
  return await db.transaction(function* (q) {
    yield* q.exec(q.orm.insert(q.t.workItem).values({ ...row, state: "queued", position: 0 }));
    yield* insertStartedRunSteps(q, id, row.createdAt);
    yield* holdTurnSteps(
      q,
      id,
      workAtPlace({ state: "queued", step: "implement" }),
      Math.max(0, row.createdAt),
    );
    return yield* configureQueuedItemSteps(q, id, input);
  });
}

export function* beginImplementRunSteps(
  q: Q,
  itemId: string,
  now: number,
  checkpoint?: Checkpoint,
  agent = "cursor",
) {
  yield* applyWorkItemEventSteps(q, itemId, "dispatched");
  const run = yield* insertRunSteps(q, {
    itemId,
    now,
    status: "active",
    kind: "implement",
    agent,
  });
  yield* setCurrentRunSteps(q, itemId, run.id);
  if (checkpoint !== undefined) yield* saveCheckpointSteps(q, itemId, checkpoint);
  const item = yield* getWorkItemSteps(q, itemId);
  if (item === null) throw new Error(`missing ${itemId}`);
  return { item, run };
}

export async function beginImplementRun(
  store: Db,
  itemId: string,
  now: number,
  checkpoint?: Checkpoint,
  agent = "cursor",
): Promise<{ item: WorkItemRecord; run: StoredRun }> {
  return store.transaction((q) => beginImplementRunSteps(q, itemId, now, checkpoint, agent));
}

export function* enterMergeQueueSteps(q: Q, itemId: string, checkpoint: Checkpoint) {
  yield* applyWorkItemEventSteps(q, itemId, "turn_ended");
  yield* applyWorkItemEventSteps(q, itemId, "closeout_accepted");
  yield* saveCheckpointSteps(q, itemId, { ...checkpoint, phase: "merge_queue" });
}

export async function enterMergeQueue(
  store: Db,
  itemId: string,
  checkpoint: Checkpoint,
): Promise<void> {
  await store.transaction((q) => enterMergeQueueSteps(q, itemId, checkpoint));
}
