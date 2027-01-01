import { isTerminalWorkItemState, repositoryIdOf } from "../core";
import {
  applyWorkCommandSteps,
  applyWorkItemEventSteps,
  approveProposedWorkSteps,
  carriedAcceptForSteps,
  claimProposedWorkSteps,
  getConfirmedRemoteMergeSteps,
  getItemCandidateSteps,
  getItemPullRequestSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  listWorkGroupChildrenSteps,
  mergeExecutionSteps,
  openFlowSteps,
  outsideOriginSteps,
  pullExecutionSteps,
  wakeMergeCallSteps,
  workStartSteps,
  type Q,
  type Steps,
  type WorkflowStepRow,
  type WorkItemRecord,
} from "../db";
import {
  after,
  assertStepMove,
  begunWork,
  BLOCK,
  blockOf,
  commitOf,
  hasHold,
  issueWork,
  MOST_TEXT,
  sameWorkSteps,
} from "../issue-flows";
import type { Merged, Passed, Work } from "../plugins";
import { reviseWorkSteps, startWorkSteps, type StartRefusal } from "../work-start";
import type { z } from "zod";
import { decidersOf, personRefusalSteps, repositoryRefusalSteps } from "./access";
import { askStepSteps } from "./ask";
import { list } from "./definition";
import type { Run } from "./runner";

/* Why: The work of the issue keeps the machine, the tries, the limits and the costs of its four steps. Each step says where
 * the work is and for which commit, so a commit that goes back opens the steps behind it again.
 */
export const [IMPLEMENT, CLOSEOUT, PULL, MERGE] = BLOCK;
export const MERGED = "merged";
const LIMIT_MS = 2 * 60_000;
const NOT_MERGED = "Nothing was merged.";
const PASSED_BY = "The work ended before this step did.";

type Plan = z.output<typeof Work.schema>;
type Landed = z.output<typeof Merged.schema>;
type Commit = z.output<typeof Passed.schema>;
export type MergedInput = Readonly<{ run: string; step: string; itemId: string }>;

const withRows = (run: Run, rows: Readonly<Record<string, Partial<WorkflowStepRow>>>): Run => ({
  ...run,
  steps: {
    ...run.steps,
    ...Object.fromEntries(
      Object.entries(rows).map(([id, row]) => {
        if (row.state) assertStepMove(run, id, row.state);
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

const others = (run: Run, block: Block, ids: readonly string[]) => {
  const own = Object.values(block);
  return ids.filter((id) => !own.includes(id)).map((id) => [id, run.steps[id]!] as const);
};
const reopened = (run: Run, rows: readonly (readonly [string, WorkflowStepRow])[]): Run => ({
  ...run,
  steps: {
    ...run.steps,
    ...Object.fromEntries(
      rows.map(([id, { execution }]) => {
        assertStepMove(run, id, "open");
        return [id, { state: "open", ...(execution ? { execution } : {}) } as const];
      }),
    ),
  },
});

/* Invariant: How far the work is: with the agent, at Closeout, or past it. Null while it is stopped or waits for a person,
 * because then it stays at its step. */
const placeOf = ({ state }: WorkItemRecord) => {
  if (state === "queued" || state === "running") return 0;
  if (state === "verifying") return 1;
  return state === "merge_queue" ? 2 : null;
};

/* Invariant: The commit that Closeout looks at, and then the one that it let pass. */
function* headSteps(q: Q, item: WorkItemRecord, place: number): Steps<string | null> {
  const candidate = (yield* getItemCandidateSteps(q, item.id))?.sha ?? null;
  const { acceptedHead } = item;
  if (place < 2 || acceptedHead === null) return candidate ?? item.checkpoint?.wipCommit ?? null;
  if (candidate === null || candidate === acceptedHead) return acceptedHead;
  /* Security: Nobody's yes is carried over a rebase of work that came from outside, so its steps ask for the new commit. */
  const carried = (yield* carriedAcceptForSteps(q, item.id, candidate)) === acceptedHead;
  return carried && (yield* outsideOriginSteps(q, item.id)) !== null ? candidate : acceptedHead;
}

function* commitSteps(q: Q, item: WorkItemRecord, place: number): Steps<Commit | null> {
  const commit = yield* headSteps(q, item, place);
  const at = yield* getWorkItemRepositorySteps(q, item.id);
  const repository =
    (at && repositoryIdOf(at)) ?? (yield* workStartSteps(q, item.id))?.repository ?? "";
  return commit === null ? null : { repository, base: item.checkpoint?.baseSha ?? "", commit };
}

/* Invariant: What `paws/pull-request` gives, once the finished pull request has the commit that may merge. A draft that Paws
 * opened early for CI isn't finished. */
function* openedSteps(
  q: Q,
  itemId: string,
  passed: Commit,
): Steps<(Commit & { link: string }) | null> {
  const pull = yield* pullExecutionSteps(q, itemId);
  const merge = yield* mergeExecutionSteps(q, itemId);
  const finished = pull?.result?.outcome === "published" && !pull.input.early;
  const heads = [...(finished ? [pull.input.head] : []), ...(merge ? [merge.input.head] : [])];
  for (const head of heads)
    if (yield* sameWorkSteps(q, itemId, passed.commit, head)) {
      const link = (yield* getItemPullRequestSteps(q, itemId))?.pullUrl ?? pull?.result?.url ?? "";
      return { ...passed, link };
    }
  return null;
}

/* Invariant: Called once every step before the pull request is over. */
export function* startPullSteps(q: Q, run: Run): Steps<Run> {
  const { closeout, pull } = blockOf(run.definition)!;
  const passed = run.steps[closeout]!.gives as Commit | undefined;
  const gives = passed ? yield* openedSteps(q, run.itemId!, passed) : null;
  return withRows(run, { [pull]: gives ? { state: "done", gives } : { state: "running" } });
}

/* Security: Whatever was said about another commit doesn't count for this one, also a person's yes. */
function* atPlaceSteps(
  q: Q,
  run: Run,
  block: Block,
  item: WorkItemRecord,
  place: number,
): Steps<Run> {
  const { implement, closeout, pull, merge } = block;
  const found = place > 0 ? yield* commitSteps(q, item, place) : null;
  const given = (id: string) =>
    found === null || commitOf(run, id) === found.commit ? {} : { gives: found };
  let moved: string | null = null;
  for (const id of place > 1 ? [implement, closeout] : [implement]) {
    const was = commitOf(run, id);
    const same =
      found === null || (was !== null && (yield* sameWorkSteps(q, item.id, was, found.commit)));
    if (!same) moved ??= id;
  }
  const held = (id: string) =>
    place > 1 && moved === null && ["running", "done"].includes(run.steps[id]!.state)
      ? run.steps[id]!.state
      : ("open" as const);
  let next = withRows(run, {
    [implement]: { state: place > 0 ? "done" : "running", ...given(implement) },
    [closeout]:
      place > 1
        ? { state: "done", ...given(closeout) }
        : { state: place === 1 ? "running" : "open" },
    [pull]: { state: held(pull) },
    [merge]: { state: held(merge) },
  });
  if (moved !== null)
    next = reopened(
      next,
      others(next, block, after(run.definition, moved)).filter(([, { state }]) => state !== "open"),
    );
  if (place < 2)
    next = reopened(
      next,
      others(next, block, after(run.definition, place < 1 ? implement : closeout)).filter(
        ([, { state }]) => state !== "open" && state !== "done",
      ),
    );
  return next.steps[pull]!.state === "running" ? yield* startPullSteps(q, next) : next;
}

/* Invariant: What could still have held the work up holds nothing any more. */
const passedBy = (run: Run, block: Block): Run => {
  const ended = (id: string, { state }: WorkflowStepRow) =>
    ["done", "skipped"].includes(state) ||
    (state === "failed" && run.definition.steps[id]!.optional);
  const held = others(run, block, Object.keys(run.steps)).filter(
    ([id, row]) => !ended(id, row) && after(run.definition, id).includes(block.merge),
  );
  const next = reopened(run, held);
  const skipped = { state: "skipped", reason: PASSED_BY } as const;
  return withRows(next, Object.fromEntries(held.map(([id]) => [id, skipped])));
};

/* Why: The flow sees only where the work is now. Since its last look the work can have gone back and ended another way, or
 * somebody merged it at the code host. So these two steps open again before they take in the end, whatever they said before.
 */
const openedForEnd = (run: Run, { pull, merge }: Block) =>
  withRows(run, { [pull]: { state: "open" }, [merge]: { state: "open" } });

/* Invariant: Takes in where the work of the issue is, and once how it ended. A failed work can start again, so it ends
 * nothing.
 */
export function* followItemSteps(q: Q, run: Run): Steps<Run> {
  const block = blockOfRun(run);
  const item = block && (yield* getWorkItemSteps(q, run.itemId!));
  if (!block || !item) return run;
  const { implement, closeout, pull, merge } = block;
  if (!isTerminalWorkItemState(item.state)) {
    const place = begunWork(run, block) ? placeOf(item) : null;
    return place === null ? run : yield* atPlaceSteps(q, run, block, item, place);
  }
  const last = run.steps[merge]!;
  if (run.steps[implement]!.state === "skipped" || last.execution || last.state === "done")
    return run;
  if (last.state !== "open" && last.state !== "running") return run;
  if (item.state === "cancelled") return { ...run, closed: "stopped" };
  const next = openedForEnd(passedBy(run, block), block);
  const worked = { [implement]: { state: "done" }, [closeout]: { state: "done" } } as const;
  if (item.state === "completed") {
    const nothing = { state: "skipped", reason: NOT_MERGED } as const;
    return withRows(next, { ...worked, [pull]: nothing, [merge]: nothing });
  }
  const passed = yield* commitSteps(q, item, 2);
  const known = { state: "done", ...(passed ? { gives: passed } : {}) } as const;
  const gives = yield* landedSteps(q, item);
  const link = gives?.link ?? (yield* getItemPullRequestSteps(q, item.id))?.pullUrl ?? "";
  const tells = gives !== null || !wantsMerge(run, merge);
  return withRows(next, {
    ...{ [implement]: known, [closeout]: known },
    [pull]: { state: "done", ...(passed ? { gives: { ...passed, link } } : {}) },
    [merge]: tells ? { state: "done", ...(gives ? { gives } : {}) } : { state: "ready" },
  });
}

/* Invariant: While the work isn't over, this only says that the flow lets it merge. */
export function* startMergeSteps(q: Q, run: Run, now: number): Steps<Run> {
  const { merge } = blockOf(run.definition)!;
  const item = yield* getWorkItemSteps(q, run.itemId!);
  if (item?.state === "merged") return yield* askMergedSteps(q, run, merge, now);
  return withRows(run, { [merge]: { state: "running" } });
}

/* Why: Paws can know that a pull request is merged without the commit. The code host is asked only when a step needs it. */
function* askMergedSteps(q: Q, run: Run, id: string, now: number): Steps<Run> {
  const input: MergedInput = { run: run.id, step: id, itemId: run.itemId! };
  const allowedBy = run.steps[id]!.by ?? null;
  const ask = { kind: MERGED, input, changes: false, allowedBy, limitMs: LIMIT_MS };
  const execution = yield* askStepSteps(q, run, id, ask, now);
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
  const lost = by
    ? ((yield* personRefusalSteps(q, run, by)) ??
      (yield* repositoryRefusalSteps(q, run, (run.steps[from]!.gives as { value: Plan }).value)))
    : "Nobody approved what this step takes.";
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

/* Invariant: A step before the merge went a way that doesn't lead to it. */
export function neverMerges(run: Run): boolean {
  const block = blockOfRun(run);
  return (
    block !== null &&
    run.steps[block.implement]!.state === "done" &&
    [block.pull, block.merge].some((id) => run.steps[id]!.state === "skipped")
  );
}
export const withoutMerge = (run: Run): Run => {
  if (!neverMerges(run)) return run;
  const { pull, merge } = blockOf(run.definition)!;
  const skipped = [pull, merge].filter((id) => run.steps[id]!.state === "skipped");
  return withRows(run, Object.fromEntries(skipped.map((id) => [id, { reason: NOT_MERGED }])));
};

/* Why: "Not now" is an answer about the issue and not only about the run, so the work and its sub-issues close with it. A no
 * after the agent began ends the work as Stop does.
 */
export function* dropWorkSteps(q: Q, run: Run, now: number): Steps<void> {
  const block = blockOfRun(run);
  if (!block) return;
  const itemId = run.itemId!;
  const state = (yield* getWorkItemSteps(q, itemId))?.state;
  if (!state || isTerminalWorkItemState(state)) return;
  if (neverMerges(run)) {
    const stop = { type: "stop", itemId, source: "dashboard", requestedAt: now } as const;
    yield* applyWorkCommandSteps(
      q,
      stop,
      now,
      `Stopped by the workflow "${run.definition.title}".`,
    );
    return;
  }
  if (state !== "proposed") return;
  if (run.closed !== "stopped" && run.steps[block.implement]!.state !== "skipped") return;
  for (const id of [...(yield* waitingChildrenSteps(q, itemId)), itemId])
    if (yield* claimProposedWorkSteps(q, id))
      yield* applyWorkItemEventSteps(q, id, "cancel", { now });
}

/* Why: The work may wait for exactly what just happened, or its page says something else now. */
export function* tellWorkSteps(q: Q, run: Run, now: number): Steps<void> {
  const block = blockOfRun(run);
  if (block && hasHold(run.definition, block, "merge"))
    yield* wakeMergeCallSteps(q, run.itemId!, now);
}

/* Invariant: Null when a person may stop this run. While Paws works on the issue, the work has its own Stop. */
export function stopRefusal(run: Run): string | null {
  const block = blockOfRun(run);
  if (!block || !begunWork(run, block)) return null;
  return "Paws works on this issue. Stop it on the page of the work.";
}
