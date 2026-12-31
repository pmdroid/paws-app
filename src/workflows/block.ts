import { isTerminalWorkItemState } from "../core";
import {
  applyWorkItemEventSteps,
  approveProposedWorkSteps,
  claimProposedWorkSteps,
  getConfirmedRemoteMergeSteps,
  getItemCandidateSteps,
  getWorkItemSteps,
  listWorkGroupChildrenSteps,
  mergeExecutionSteps,
  openFlowSteps,
  pullExecutionSteps,
  retryExecutionSteps,
  startExecutionSteps,
  workStartSteps,
  type Q,
  type Steps,
  type WorkflowStepRow,
  type WorkItemRecord,
} from "../db";
import { BLOCK, blockOf, issueWork, MOST_TEXT } from "../issue-flows";
import type { Merged, Work } from "../plugins";
import { reviseWorkSteps, startWorkSteps, type StartRefusal } from "../work-start";
import type { z } from "zod";
import { decidersOf, personRefusalSteps } from "./access";
import { list } from "./definition";
import type { Run } from "./runner";

/* Why: The work of the issue keeps the machine, the tries, the limits and the costs of its four steps. Each step says where
 * the work is, so a commit that goes back opens the steps behind it again.
 */
export const [IMPLEMENT, , , MERGE] = BLOCK;
export const MERGED = "merged";
const LIMIT_MS = 2 * 60_000;
const NOT_MERGED = "Nothing was merged.";

type Plan = z.output<typeof Work.schema>;
type Landed = z.output<typeof Merged.schema>;
export type MergedInput = Readonly<{ run: string; step: string; itemId: string }>;

const withRows = (run: Run, rows: Readonly<Record<string, Partial<WorkflowStepRow>>>): Run => ({
  ...run,
  steps: {
    ...run.steps,
    ...Object.fromEntries(
      Object.entries(rows).map(([id, row]) => {
        const { reason: _, ...before } = run.steps[id]!;
        return [id, { ...before, ...row } as WorkflowStepRow];
      }),
    ),
  },
});

const wantsMerge = ({ definition }: Run, merge: string) =>
  Object.values(definition.steps).some(({ takes }) =>
    Object.values(takes).flatMap(list).includes(merge),
  );

/* Invariant: What `paws/merge` gives. Null while nobody knows the merged commit. */
export function* landedSteps(q: Q, item: WorkItemRecord): Steps<Landed | null> {
  const merge = yield* getConfirmedRemoteMergeSteps(q, item.id);
  if (!merge?.mergeSha) return null;
  return {
    repository: `${merge.repositoryOwner}/${merge.repositoryName}`,
    base: item.checkpoint?.baseSha ?? "",
    commit: item.acceptedHead ?? merge.mergeSha,
    link: merge.pullUrl ?? "",
    merged: merge.mergeSha,
  };
}

type Block = NonNullable<ReturnType<typeof blockOf>>;
const blockOfRun = (run: Run) => (run.itemId === null ? null : blockOf(run.definition));

/* Invariant: The step of the block that the work is at. Null while nobody works on it. */
const atStep = (run: Run, { implement, closeout, pull, merge }: Block) =>
  [implement, closeout, pull, merge].find((id) => {
    const { state, execution } = run.steps[id]!;
    return state === "running" && !execution;
  }) ?? null;

const atWork = (run: Run, block: Block, now: string) => {
  const order = [block.implement, block.closeout, block.pull, block.merge];
  const at = order.indexOf(now);
  const stateAt = (index: number) => (index < at ? "done" : index === at ? "running" : "open");
  return withRows(run, Object.fromEntries(order.map((id, i) => [id, { state: stateAt(i) }])));
};

/* Invariant: The pull request has the commit that may merge. */
function* pullHasCommitSteps(q: Q, itemId: string): Steps<boolean> {
  const head = (yield* getItemCandidateSteps(q, itemId))?.sha;
  const [pull, merge] = [
    yield* pullExecutionSteps(q, itemId),
    yield* mergeExecutionSteps(q, itemId),
  ];
  return (
    head !== undefined &&
    ((pull?.input.head === head && pull.result?.outcome === "published") ||
      merge?.input.head === head)
  );
}

/* Why: While the work is stopped or waits for a person, it stays at its step. */
function* stepOfWorkSteps(q: Q, item: WorkItemRecord, block: Block): Steps<string | null> {
  switch (item.state) {
    case "queued":
    case "running":
      return block.implement;
    case "verifying":
      return block.closeout;
    case "merge_queue":
      return (yield* pullHasCommitSteps(q, item.id)) ? block.merge : block.pull;
    default:
      return null;
  }
}

/* Invariant: Takes in where the work of the issue is, and once how it ended. A failed work can start again, so it ends
 * nothing.
 */
export function* followItemSteps(q: Q, run: Run, now: number): Steps<Run> {
  const block = blockOfRun(run);
  const item = block && (yield* getWorkItemSteps(q, run.itemId!));
  if (!block || !item) return run;
  const { implement, closeout, pull, merge } = block;
  if (!isTerminalWorkItemState(item.state)) {
    const at = atStep(run, block) && (yield* stepOfWorkSteps(q, item, block));
    return at ? atWork(run, block, at) : run;
  }
  const last = run.steps[merge]!;
  if (run.steps[implement]!.state === "skipped" || last.execution || last.state === "done")
    return run;
  if (last.state !== "open" && last.state !== "running") return run;
  if (item.state === "cancelled") return { ...run, closed: "stopped" };
  const worked = { [implement]: { state: "done" }, [closeout]: { state: "done" } } as const;
  if (item.state === "completed") {
    const nothing = { state: "skipped", reason: NOT_MERGED } as const;
    return withRows(run, { ...worked, [pull]: nothing, [merge]: nothing });
  }
  const gives = yield* landedSteps(q, item);
  const known = gives !== null || !wantsMerge(run, merge);
  const landed = withRows(run, {
    ...worked,
    [pull]: { state: "done" },
    [merge]: known ? { state: "done", ...(gives ? { gives } : {}) } : { state: "ready" },
  });
  return known ? landed : yield* askMergedSteps(q, landed, merge, now);
}

/* Why: Paws can know that a pull request is merged without the commit. The code host is asked only when a step needs it. */
export function* askMergedSteps(q: Q, run: Run, id: string, now: number): Steps<Run> {
  const row = run.steps[id]!;
  const input: MergedInput = { run: run.id, step: id, itemId: run.itemId! };
  const execution = row.execution
    ? yield* retryExecutionSteps(q, row.execution, row.by ?? null, now, input)
    : yield* startExecutionSteps(
        q,
        {
          ...{ workspaceId: run.workspaceId, team: run.team, kind: MERGED, input },
          ...{ key: `workflow:${run.id}:${id}`, changes: false, allowedBy: null },
          limitMs: LIMIT_MS,
        },
        now,
      );
  return withRows(run, { [id]: { state: "running", execution } });
}

class NotStarted extends Error {}
type Did = { ok: true } | { ok: false; refusal: StartRefusal };
const must = <T extends Did>(did: T): Extract<T, { ok: true }> => {
  if (!did.ok) throw new NotStarted(did.refusal.message);
  return did as Extract<T, { ok: true }>;
};

/* Security: The plan is the issue as it stands, or what a person said yes to. The person must still have access. */
function* planSteps(
  q: Q,
  run: Run,
  implement: string,
): Steps<{ plan: Plan; by: string | null; shown: boolean }> {
  const from = run.definition.steps[implement]!.takes.plan as string;
  if (from === "trigger") return { plan: run.input as Plan, by: null, shown: true };
  const [by = null] = decidersOf(run, [from]);
  const lost = by ? yield* personRefusalSteps(q, run, by) : "Nobody approved what this step takes.";
  if (lost !== null) throw new NotStarted(lost);
  const show = run.definition.steps[from]!.takes.show as string;
  const seen = (show === "trigger" ? run.input : run.steps[show]?.gives) as Plan | undefined;
  const shown = seen?.text === (run.input as Plan).text;
  return { plan: (run.steps[from]!.gives as { value: Plan }).value, by, shown };
}

function* approvedTextSteps(
  q: Q,
  run: Run,
  { plan, by, shown }: { plan: Plan; by: string; shown: boolean },
  now: number,
): Steps<void> {
  const was = run.input as Plan;
  const itemId = run.itemId!;
  const actor = { workspaceId: run.workspaceId, userId: by };
  const text = plan.text !== was.text;
  // Why: The person saw only the beginning, so an edit of it would drop the rest.
  if (text && shown && was.text.length >= MOST_TEXT)
    throw new NotStarted("This issue is too long to change it here. Change it in the tracker.");
  const flag = plan.flag ? `\n\nPut the new code behind the feature flag \`${plan.flag}\`.` : "";
  if (!text && !flag && plan.title === was.title && plan.repository === was.repository) return;
  // Why: The plan may hold only the beginning of a long text, so a flag alone is added to the whole one.
  const whole = (yield* getWorkItemSteps(q, itemId))?.brief?.issue?.description ?? "";
  const changed = must(
    yield* reviseWorkSteps(q, {
      ...{ actor, itemId, title: plan.title, decided: true, byFlow: true, now },
      ...(text || flag ? { brief: `${text ? plan.text : whole}${flag}` } : {}),
      ...(text ? { acceptanceCriteria: null } : {}),
      ...(plan.repository === was.repository ? {} : { repository: plan.repository || null }),
    }),
  );
  const { needsApproval, version } = changed.start;
  if (needsApproval) yield* approveProposedWorkSteps(q, { itemId, approvedBy: by, version, now });
}

/* Security: The only way to the agent for an issue with a flow. Whoever handed the issue over stays the one who pays, and the
 * yes counts for exactly the text that it showed. */
function* startWorkOfSteps(q: Q, run: Run, implement: string, now: number): Steps<void> {
  const itemId = run.itemId!;
  const actor = { workspaceId: run.workspaceId, userId: run.steps[implement]!.by! };
  const workOf = function* () {
    const item = yield* getWorkItemSteps(q, itemId);
    const start = yield* workStartSteps(q, itemId);
    if (!item || !start) throw new NotStarted("The work of this issue is gone.");
    return issueWork({ item, start });
  };
  const { plan, by, shown } = yield* planSteps(q, run, implement);
  if ((yield* workOf()).content !== run.content)
    throw new NotStarted("The issue changed. Hand it over again.");
  if (by !== null) yield* approvedTextSteps(q, run, { plan, by, shown }, now);
  const { content } = yield* workOf();
  must(yield* startWorkSteps(q, { actor, itemId, flow: { run: run.id, content }, now }));
  for (const id of yield* waitingChildrenSteps(q, itemId))
    must(yield* startWorkSteps(q, { actor, itemId: id, now }));
}

/* Invariant: The sub-issues that wait together with this issue. One that was closed meanwhile isn't among them, and neither is
 * one that waits for a flow of its own. */
function* waitingChildrenSteps(q: Q, itemId: string): Steps<string[]> {
  const waiting: string[] = [];
  for (const { id, state } of yield* listWorkGroupChildrenSteps(q, itemId)) {
    if (state !== "proposed") continue;
    const item = yield* getWorkItemSteps(q, id);
    const start = yield* workStartSteps(q, id);
    if (!item?.issue || !start || start.needsApproval || (yield* openFlowSteps(q, id))) continue;
    waiting.push(id);
  }
  return waiting;
}

export function* startBlockSteps(q: Q, run: Run, now: number): Steps<Run> {
  const { implement } = blockOf(run.definition)!;
  try {
    yield* q.transaction((tx) => startWorkOfSteps(tx, run, implement, now));
  } catch (error) {
    if (!(error instanceof NotStarted)) throw error;
    return withRows(run, { [implement]: { state: "failed", reason: error.message } });
  }
  return withRows(run, { [implement]: { state: "running" } });
}

/* Why: "Not now" is an answer about the issue and not only about the run, so the work and its sub-issues close with it. */
export function* dropWorkSteps(q: Q, run: Run, now: number): Steps<void> {
  const block = blockOfRun(run);
  if (!block || run.steps[block.implement]!.state !== "skipped") return;
  if ((yield* getWorkItemSteps(q, run.itemId!))?.state !== "proposed") return;
  for (const id of [...(yield* waitingChildrenSteps(q, run.itemId!)), run.itemId!])
    if (yield* claimProposedWorkSteps(q, id))
      yield* applyWorkItemEventSteps(q, id, "cancel", { now });
}

/* Invariant: Null when a person may stop this run. While Paws works on the issue, the work has its own Stop. */
export function stopRefusal(run: Run): string | null {
  const block = blockOfRun(run);
  if (!block || atStep(run, block) === null) return null;
  return "The agent works on this issue. Stop it on the page of the work.";
}
