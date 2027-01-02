import { blockOf, type Block } from "../core";
import {
  carriedAcceptForSteps,
  getWorkItemSteps,
  newestFlowSteps,
  outsideOriginSteps,
  wakeRunSteps,
  type Q,
  type Steps,
} from "../db";
import type { IssueRun } from "./flows";
import { before, inOrder, SHIPPED_FLOW, type FlowShape } from "./shape";

export type HeldStep = "pull" | "merge";
/* Invariant: Why the work waits, in words for a person. */
export type FlowHold = Readonly<{ run: string; revision: number; message: string }>;

/* Invariant: The commit that a step of the work gave last. */
export const commitOf = ({ steps }: Pick<IssueRun, "steps">, id: string): string | null =>
  (steps[id]?.gives as { commit?: string } | undefined)?.commit ?? null;

/* Invariant: The agent has begun, and nobody knows yet how the work ends. */
export function begunWork(
  { started, steps }: Pick<IssueRun, "started" | "steps">,
  { implement, merge }: Block,
) {
  const { state, execution } = steps[merge]!;
  return (
    started &&
    steps[implement]!.state !== "skipped" &&
    !execution &&
    ["open", "ready", "running", "failed"].includes(state)
  );
}

/* Why: The status of work lies below the flows and can't read them itself, so whoever asks for one gives it these. */
export const FLOW_RULES = {
  ...{ shipped: SHIPPED_FLOW, blockOf, inOrder },
};

export const hasHold = (
  { steps }: Pick<FlowShape, "steps">,
  { pull, merge }: Block,
  at: HeldStep,
) => steps[pull]!.when !== undefined || (at === "merge" && steps[merge]!.when !== undefined);

/* Invariant: The steps of other kinds that this one still waits for, directly or through others. */
export function heldBy({ definition, steps }: IssueRun, block: Block, id: string): string[] {
  const own = new Set(Object.values(block));
  const held = new Set<string>();
  const look = (one: string) => {
    for (const need of before(definition.steps[one]!)) {
      if (need === "trigger" || own.has(need) || held.has(need)) continue;
      const { state } = steps[need]!;
      const over =
        state === "done" ||
        state === "skipped" ||
        (state === "failed" && definition.steps[need]!.optional);
      if (over) continue;
      held.add(need);
      look(need);
    }
  };
  look(id);
  return [...held];
}

/* Invariant: What an issue whose commit passed Closeout waits for now. Empty when its flow doesn't hold it up. */
export function heldNow(run: IssueRun, block: Block): string[] {
  if (!begunWork(run, block) || run.steps[block.closeout]!.state !== "done") return [];
  const next = run.steps[block.pull]!.state === "open" ? block.pull : block.merge;
  if ([block.pull, block.merge].some((id) => run.steps[id]!.state === "failed")) return [];
  return heldBy(run, block, next).filter((id) => run.steps[id]!.state !== "open");
}

function waitLine(run: IssueRun, block: Block, id: string): string {
  const flow = `the workflow "${run.definition.title}"`;
  if (run.closed) return `Closeout passed, but ${flow} was stopped.`;
  const held = heldBy(run, block, id).map((step) => ({ step, state: run.steps[step]!.state }));
  const stuck = held.find(({ state }) => state === "failed" || state === "unclear");
  if (stuck)
    return `Closeout passed, but the step ${stuck.step} of ${flow} failed. Somebody has to look at it there.`;
  if (held.some(({ state }) => state === "asking"))
    return `Closeout passed. Waiting for a person to decide in ${flow}.`;
  const [next] = held;
  return next
    ? `Closeout passed. Waiting for the step ${next.step} of ${flow}.`
    : `Closeout passed. Waiting for ${flow}.`;
}

/* Security: A person's yes counts for one exact commit. The lane carries it only over its own rebase of the same change, as it
 * does for the approval of a risk, and never for work that came from outside.
 */
export function* sameWorkSteps(q: Q, itemId: string, commit: string, head: string): Steps<boolean> {
  if (head === commit) return true;
  if ((yield* carriedAcceptForSteps(q, itemId, head)) !== commit) return false;
  return (yield* outsideOriginSteps(q, itemId)) === null;
}

/* Security: Asked in the transaction that starts the act. Null when the flow lets this step run for exactly this commit. It can
 * only hold the work back, and never stands in for Closeout, a review or an approval.
 */
export function* flowHoldSteps(
  q: Q,
  itemId: string,
  at: HeldStep,
  head: string,
): Steps<FlowHold | null> {
  const seen = yield* newestFlowSteps<FlowShape>(q, itemId);
  if (!seen) throw new Error(`The work ${itemId} has started and has no workflow run.`);
  const block = blockOf(seen.definition);
  if (!block || !hasHold(seen.definition, block, at)) return null;
  yield* getWorkItemSteps(q, itemId, true);
  const run = (yield* newestFlowSteps<FlowShape>(q, itemId))!;
  if (!run.started || run.steps[block.implement]!.state === "skipped") return null;
  const commit = commitOf(run, block.closeout);
  const same = commit !== null && (yield* sameWorkSteps(q, itemId, commit, head));
  const { state } = run.steps[block[at]]!;
  if (same && !run.closed && (state === "running" || state === "done")) return null;
  const { id, revision } = run;
  const message = same ? waitLine(run, block, block[at]) : "Its workflow looks at the new commit.";
  return { run: id, revision, message };
}

/* Why: The run may not know yet what the work did last, and then nothing else would tell it. */
export const holdFlowSteps = (q: Q, { run, revision }: FlowHold, head: string, now: number) =>
  wakeRunSteps(q, run, `held:${revision}:${head}`, now);
