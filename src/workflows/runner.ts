import { createHash } from "node:crypto";
import {
  addWorkflowRunSteps,
  cancelExecutionSteps,
  endWorkflowRunSteps,
  executionsSteps,
  isOpenExecution,
  lockNewestWorkflowRunSteps,
  lockWorkflowRunSteps,
  nameWorkflowStepSteps,
  saveWorkflowRunSteps,
  takesPlace,
  unnamedWorkflowStepsSteps,
  workflowTeamMachinesSteps,
  type Execution,
  type Q,
  type Steps,
  type WorkflowRunRow,
  type WorkflowStepRow,
} from "../db";
import { errorSummary, storable, storableJson } from "../core";
import { settingsOf } from "./model-pick";
import { assertRunMove, assertStepMove, BLOCK } from "../issue-flows";
import { Thing, type Event, type Step } from "../plugins";
import { canonicalJson } from "../runner-protocol";
import { personRefusalSteps } from "./access";
import { askStepSteps } from "./ask";
import {
  CLOSEOUT,
  dropWorkSteps,
  followItemSteps,
  IMPLEMENT,
  MERGE,
  PULL,
  startBlockSteps,
  startMergeSteps,
  startPullSteps,
  stopRefusal,
  tellWorkSteps,
  withoutMerge,
} from "./block";
import {
  after,
  DECISION,
  FAILED,
  list,
  missesPlugin,
  ways,
  type Definition,
  type Kit,
} from "./definition";
import { settle, stateOf, type RunState } from "./next";
import { checkedResult } from "./results";
import { fixedWords } from "./step-says";

export { DECISION };
export type Run = WorkflowRunRow<Definition>;
export type AnyCall = Parameters<NonNullable<Step["run"]>>[1];
export type With = Readonly<{ kit: Kit; now: number }>;
export type StepInput = Readonly<{ run: string; step: string; hint?: string }>;

export const STEP = "step";
export const ASK = "ask";
export const LOOK = "look";
const LIMIT_MS = 5 * 60_000;
export const SIDE_BY_SIDE = 4;
const SETUP = "An admin has to set up the plugin of this step. Then it goes on by itself.";
export const NO_MACHINES = "This team may not use virtual machines for workflows.";

export const fits = (settings: Readonly<Record<string, unknown>>, { about }: Event) =>
  Object.entries(settings).every(([name, value]) =>
    Array.isArray(value) ? value.includes(about[name]) : about[name] === value,
  );

/* Invariant: The order of the fields says nothing, so the same content in another order is the same event. */
export const contentOf = (gives: unknown) =>
  createHash("sha256")
    .update(canonicalJson(gives) ?? "")
    .digest("hex");

export const runState = (run: Pick<Run, "closed" | "definition" | "steps">): RunState =>
  run.closed ?? stateOf(run.definition, run.steps);

const decided = ({ definition, steps }: Run) =>
  Object.entries(definition.steps).some(
    ([id, { use }]) => use === DECISION && steps[id]?.state === "done",
  );

const put = (run: Run, id: string, row: WorkflowStepRow): Run => {
  assertStepMove(run, id, row.state);
  return { ...run, steps: { ...run.steps, [id]: row } };
};

const takesOf = (run: Run, id: string) =>
  Object.fromEntries(
    Object.entries(run.definition.steps[id]!.takes).map(([port, ref]) => {
      const values = list(ref)
        .filter((one) => one === "trigger" || run.steps[one]!.state === "done")
        .map((one) => (one === "trigger" ? run.input : run.steps[one]!.gives));
      return [port, typeof ref === "string" ? values[0] : values];
    }),
  );

/* Why: A `many` port gets a list, also when the file names only one step. */
const shaped = (step: Step, takes: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(step.takes).map(([name, { many }]) => {
      const value = takes[name];
      return [name, many && !Array.isArray(value) ? (value === undefined ? [] : [value]) : value];
    }),
  );

export function callOf(kit: Kit, run: Run, id: string): AnyCall {
  const own = run.definition.steps[id]!;
  const step = kit.steps.get(own.use)!;
  const missing = Object.values(own.takes)
    .flatMap(list)
    .flatMap((ref) => {
      const { state, reason } = run.steps[ref] ?? {};
      if (!reason || (state !== "failed" && state !== "skipped")) return [];
      const { use, title = kit.steps.get(use)?.title ?? ref } = run.definition.steps[ref]!;
      return [`${title}: ${reason}`];
    });
  return {
    key: `${run.id}:${id}`,
    subject: run.subject,
    missing,
    takes: shaped(step, takesOf(run, id)),
    settings: step.settings?.parse(settingsOf(step, own.with).own) ?? {},
  };
}

/* Invariant: What an agent found, checked like the result of every other step. It throws with the reason. */
function settled(kit: Kit, run: Run, id: string, result: unknown) {
  const { use } = run.definition.steps[id]!;
  const step = kit.steps.get(use);
  if (!step?.agent) throw new Error(`No installed plugin has the step ${use}.`);
  const answer = step.agent.answer.safeParse((result as { answer?: unknown } | null)?.answer);
  if (!answer.success) throw new Error("The agent's answer doesn't fit its form.");
  const call = callOf(kit, run, id);
  const came = step.agent.settle(answer.data, call, run.definition.repositories);
  return checkedResult(step, call.settings, came);
}

/* Invariant: How a step ended, once its execution did. */
function ending(kit: Kit, run: Run, id: string, execution: Execution | undefined): WorkflowStepRow {
  const row = run.steps[id]!;
  if (!execution || isOpenExecution(execution.state)) return row;
  const { reason, result, state } = execution;
  if (state === "unclear") return { ...row, state, reason: reason ?? "" };
  if (state !== "done") return { ...row, state: "failed", reason: reason ?? "" };
  let came = result as { gives: unknown; choice?: string };
  if (execution.kind === LOOK)
    try {
      came = settled(kit, run, id, result);
    } catch (error) {
      return { ...row, state: "failed", reason: storable(errorSummary(error)) };
    }
  const { gives, choice } = came;
  const { reason: _, ...rest } = row;
  return { ...rest, state: "done", gives, ...(choice ? { choice } : {}) };
}

/* Security: A machine costs money before anybody pressed Start work. By itself one starts only where a step chose this way,
 * and never because a step failed.
 */
export const startsItself = ({ definition, steps }: Run, id: string) =>
  ways(definition.steps[id]!.when).some(
    ({ step, choice }) => choice !== FAILED && steps[step]!.choice === choice,
  );

function* startStep(q: Q, { kit, now }: With, run: Run, id: string): Steps<Run> {
  const { use } = run.definition.steps[id]!;
  const step = kit.steps.get(use);
  const row = run.steps[id]!;
  if (use === DECISION) return put(run, id, { ...row, state: "asking" });
  if (use === IMPLEMENT) return yield* startBlockSteps(q, run, now);
  if (use === CLOSEOUT) return put(run, id, { ...row, state: "running" });
  if (use === PULL) return yield* startPullSteps(q, run);
  if (use === MERGE) return yield* startMergeSteps(q, run, now);
  if (!step)
    return put(run, id, {
      ...row,
      state: "failed",
      reason: `No installed plugin has the step ${use}.`,
    });
  let by = row.by ?? null;
  if (step.agent) {
    const { machines, machinesBy } = yield* workflowTeamMachinesSteps(q, run.workspaceId, run.team);
    if (machines === "off") return put(run, id, { ...row, state: "failed", reason: NO_MACHINES });
    if (!by && !(machines === "automatic" && startsItself(run, id)))
      return put(run, id, { ...row, state: "asking" });
    by ??= machinesBy;
  }
  const input: StepInput = { run: run.id, step: id, ...(row.hint ? { hint: row.hint } : {}) };
  const kind = step.agent ? LOOK : step.ask ? ASK : STEP;
  const ask = { kind, input, changes: !!step.outside, allowedBy: by, limitMs: LIMIT_MS };
  const execution = yield* askStepSteps(q, run, id, ask, now);
  return put(run, id, { ...row, state: "running", execution });
}

/* Invariant: A ready step whose plugin isn't set up waits without an execution, so it has no clock and takes no place. Here no
 * code of the plugin runs.
 */
function heldForSetup({ kit, now }: With, run: Run): Run {
  for (const [id, { setupSince, ...row }] of Object.entries(run.steps)) {
    const holds = row.state === "ready" && missesPlugin(kit, run.definition.steps[id]!.use);
    if (holds === (setupSince !== undefined)) continue;
    const { reason: _, ...free } = row;
    run = put(run, id, holds ? { ...row, setupSince: now, reason: SETUP } : free);
  }
  return run;
}

const FREE = new Set<string>([DECISION, ...BLOCK]);
const isAt = (run: Run, id: string, execution: string) =>
  run.steps[id]!.state === "running" && run.steps[id]!.execution === execution;

/* Invariant: Once for each step, with the plugin that is installed then. A step whose plugin is missing gets them later. */
function* nameSteps(q: Q, { kit }: With, run: Run): Steps<void> {
  for (const id of yield* unnamedWorkflowStepsSteps(q, run.id)) {
    const own = run.definition.steps[id];
    const step = own && kit.steps.get(own.use);
    if (!step) continue;
    const { title } = step;
    /* Why: Paws' four steps run on the work of the issue, so only its saved rows say which state counts. */
    const states = (BLOCK as readonly string[]).includes(own.use) ? undefined : step.states;
    yield* nameWorkflowStepSteps(q, run.id, id, { title, words: fixedWords(states, own) });
  }
}

/* Invariant: Called with the lock of the run. Takes in what ended and starts what can start, as often as anybody likes. */
function* moveSteps(q: Q, context: With, was: Run, changed: Run): Steps<Run> {
  yield* nameSteps(q, context, was);
  const waiting = Object.values(changed.steps).flatMap(({ state, execution }) =>
    state === "running" && execution ? [execution] : [],
  );
  const came = new Map((yield* executionsSteps(q, waiting)).map((one) => [one.id, one]));
  let run = yield* followItemSteps(q, changed);
  if (run.closed) {
    assertRunMove(was, run.closed);
    yield* endWorkflowRunSteps(q, was, run.closed, "The work was cancelled.", context.now);
    return run;
  }
  for (const [id, { execution }] of Object.entries(changed.steps))
    if (execution && isAt(changed, id, execution) && isAt(run, id, execution))
      run = put(run, id, ending(context.kit, run, id, came.get(execution)));
  for (;;) {
    const now = settle(run.definition, run.steps);
    for (const [id, { state }] of Object.entries(now)) assertStepMove(run, id, state);
    const steps = Object.entries(run.steps).map(([id, row]) => [id, { ...row, ...now[id] }]);
    run = { ...run, steps: Object.fromEntries(steps) };
    run = heldForSetup(context, run);
    const all = Object.entries(run.steps);
    const taken = all.filter(([, { state, execution }]) => {
      if (state !== "running" || !execution) return false;
      const one = came.get(execution);
      return !one || takesPlace(one, context.now);
    });
    const full = taken.length >= SIDE_BY_SIDE;
    const [next] = all.find(
      ([id, row]) =>
        row.state === "ready" &&
        row.setupSince === undefined &&
        !(full && !FREE.has(run.definition.steps[id]!.use)),
    ) ?? [null];
    if (next === null) break;
    run = yield* startStep(q, context, run, next);
  }
  run = withoutMerge(run);
  for (const [id, { execution }] of Object.entries(changed.steps)) {
    const one = execution && came.get(execution);
    if (one && isOpenExecution(one.state) && !isAt(run, id, one.id))
      yield* cancelExecutionSteps(q, one.id, "The work went on without this step.", context.now);
  }
  const state = runState(run);
  assertRunMove(was, state);
  if (yield* saveWorkflowRunSteps(q, was, { ...run, state }, context.now))
    yield* tellWorkSteps(q, run, context.now);
  yield* dropWorkSteps(q, run, context.now);
  return { ...run, state };
}

export function* advanceSteps(q: Q, context: With, runId: string): Steps<Run | null> {
  const run = yield* lockWorkflowRunSteps<Definition>(q, runId);
  if (!run || run.endedAt !== null) return null;
  return yield* moveSteps(q, context, run, run);
}

/* Invariant: Every step begins open, and nothing of it is known. */
const openSteps = (definition: Definition) =>
  Object.fromEntries(Object.keys(definition.steps).map((id) => [id, { state: "open" as const }]));

export type Place = Pick<Run, "workspaceId" | "workflow" | "team" | "definition" | "commit">;

const TRIES = 5;
/* Invariant: The same event again gives the run that it already started. Other content replaces a run that nobody decided yet. */
export function* beginSteps(
  q: Q,
  context: With,
  at: Place,
  trigger: string,
  event: Pick<Event, "key" | "gives">,
): Steps<string> {
  const { workspaceId, workflow } = at;
  const subject = `${trigger.split("/")[0]}:${event.key}`;
  const content = contentOf(event.gives);
  for (let count = 0; count < TRIES; count++) {
    const last = yield* lockNewestWorkflowRunSteps<Definition>(q, {
      workspaceId,
      workflow,
      subject,
    });
    if (last && (last.content === content || decided(last))) return last.id;
    if (last && last.endedAt === null) {
      assertRunMove(last, "replaced");
      yield* endWorkflowRunSteps(q, last, "replaced", "A newer version came.", context.now);
    }
    const run = yield* addWorkflowRunSteps<Definition>(
      q,
      {
        ...at,
        ...{ itemId: null, why: null },
        ...{ subject, trigger, content, input: event.gives, version: (last?.version ?? 0) + 1 },
      },
      openSteps(at.definition),
      context.now,
    );
    if (run) return (yield* moveSteps(q, context, run, run)).id;
  }
  throw new Error("Other control planes kept starting this workflow");
}

/* Invariant: `seen` is the revision that the person looked at. An old page changes nothing. */
export type Pressing = Readonly<{ workspaceId: string; runId: string; by: string; seen: number }>;
export type Pressed = Readonly<{ kind: "saved" } | { kind: "refused"; reason: string }>;
const refused = (reason: string): Pressed => ({ kind: "refused", reason });

/* Invariant: The work moved on, and took a step with it that this person may have looked at. */
function* wentOnSteps(q: Q, run: Run): Steps<boolean> {
  const next = yield* followItemSteps(q, run);
  const own = new Set<string>(BLOCK);
  return (
    next.closed !== run.closed ||
    Object.entries(next.steps).some(
      ([id, row]) => row.state !== run.steps[id]!.state && !own.has(run.definition.steps[id]!.use),
    )
  );
}

/* Invariant: What the press does. A string is why Paws can't do it. */
export type How = (q: Q, run: Run) => Steps<Run | string>;
/* Security: Every change by a person goes through here, and asks first whether this person may still change this run. */
export function* personSteps(q: Q, context: With, who: Pressing, how: How): Steps<Pressed> {
  const run = yield* lockWorkflowRunSteps<Definition>(q, who.runId);
  if (run?.workspaceId !== who.workspaceId) return refused("This run doesn't exist.");
  const no = yield* personRefusalSteps(q, run, who.by);
  if (no) return refused(no);
  if (run.endedAt !== null) return refused("This run is closed.");
  if (run.revision !== who.seen) return refused("The run went on. Look at it again.");
  if (yield* wentOnSteps(q, run)) {
    yield* moveSteps(q, context, run, run);
    return refused("The work went on, so this no longer counts. Look at it again.");
  }
  const next = yield* how(q, run);
  if (typeof next === "string") return refused(next);
  if (next.closed) {
    assertRunMove(run, next.closed);
    yield* endWorkflowRunSteps(q, run, next.closed, "Somebody stopped the run.", context.now);
    yield* dropWorkSteps(q, next, context.now);
  } else yield* moveSteps(q, context, run, next);
  return { kind: "saved" };
}

const plainly = (how: (run: Run) => Run | string): How =>
  function* (_q, run) {
    yield* [];
    return how(run);
  };

const shownBy = (kit: Kit, run: Run, shown: string) =>
  shown === "trigger"
    ? kit.triggers.get(run.trigger)?.gives
    : kit.steps.get(run.definition.steps[shown]?.use ?? "")?.gives;

export type Decision = Readonly<{ choice: string; value: unknown; belongsTo?: unknown }>;

/* Invariant: The first press counts. */
export const decide = ({ kit, now }: With, id: string, by: string, given: Decision): How =>
  plainly((run) => {
    const own = run.definition.steps[id];
    if (own?.use !== DECISION) return "There is nothing to decide here.";
    if (run.steps[id]!.state !== "asking") return "Somebody already decided this.";
    const { choices = {} } = own.with as { choices?: Readonly<Record<string, string>> };
    const { choice } = given;
    if (!Object.hasOwn(choices, choice)) return "This choice isn't in the workflow.";
    const from = shownBy(kit, run, own.takes.show as string);
    const read = from?.schema.safeParse(storableJson(given.value));
    const about = Thing.optional().safeParse(storableJson(given.belongsTo));
    if (!read?.success || !about.success) return "The text doesn't fit its form.";
    const value = read.data;
    for (const step of Object.values(run.definition.steps)) {
      if (!ways(step.when).some((one) => one.step === id && one.choice === choice)) continue;
      for (const { contract, full } of Object.values(kit.steps.get(step.use)?.takes ?? {})) {
        const empty = full.find(
          (name) => !String((value as Readonly<Record<string, unknown>>)?.[name] ?? "").trim(),
        );
        if (contract.approves && empty) return `"${empty}" is still empty.`;
      }
    }
    const gives = { value, by, at: now, ...(about.data ? { belongsTo: about.data } : {}) };
    return put(run, id, { ...run.steps[id]!, state: "done", choice, by, gives });
  });

/* Security: Starts the virtual machine of a step, or goes on without it. This doesn't approve any work. */
export const machine = (id: string, by: string, go: boolean): How =>
  plainly((run) => {
    const row = run.steps[id];
    if (row?.state !== "asking" || run.definition.steps[id]!.use === DECISION)
      return "There is no virtual machine to start here.";
    if (go) return put(run, id, { ...row, by, state: "ready" });
    return put(run, id, { ...row, by, state: "skipped", reason: "A person went on without it." });
  });

/* Why: What a step said about the old text would stand beside the new one. A yes that a person gave stays, with its steps. */
function saidOnTheWay(definition: Definition, from: string, to: string): string[] {
  const between = after(definition, from).filter((one) => after(definition, one).includes(to));
  const decisions = between.filter((one) => definition.steps[one]!.use === DECISION);
  const rest = new Set(decisions.flatMap((one) => [one, ...after(definition, one)]));
  return between.filter((one) => !rest.has(one));
}
const emptied = (run: Run, id: string): Run => {
  const { execution } = run.steps[id]!;
  return put(run, id, { state: "open", ...(execution ? { execution } : {}) });
};

/* Invariant: Asks the helper once more for what a decision shows. The old text can't be approved any more. */
export const again = ({ kit }: With, id: string, by: string, hint?: string): How =>
  plainly((run) => {
    const own = run.definition.steps[id];
    const shown = own?.takes.show as string;
    const step = run.definition.steps[shown];
    if (
      own?.use !== DECISION ||
      run.steps[id]!.state !== "asking" ||
      !step ||
      !kit.steps.get(step.use)?.ask
    )
      return "There is no text to write again here.";
    const { execution, gives } = run.steps[shown]!;
    const open = put(run, shown, {
      ...{ state: "open", gives, by },
      ...(execution ? { execution } : {}),
      ...(hint ? { hint: storable(hint) } : {}),
    });
    return put(saidOnTheWay(run.definition, shown, id).reduce(emptied, open), id, {
      state: "open",
    });
  });

/* Why: When the helper is off, at its limit or failed, a person writes the text. A decision still comes after it. */
export function mayWrite(kit: Kit, run: Run, id: string, held: Execution | undefined): boolean {
  const { steps } = run.definition;
  const step = steps[id] && kit.steps.get(steps[id].use);
  const shown = Object.values(steps).some(
    ({ use, takes }) => use === DECISION && takes.show === id,
  );
  const { state } = run.steps[id] ?? {};
  const free =
    state === "failed" ||
    (state === "running" && held?.state === "waiting") ||
    (state === "open" && !steps[id]!.when);
  return !!step?.ask && !step.choices && shown && free;
}
export const write = ({ kit, now }: With, id: string, by: string, value: unknown): How =>
  function* (q, run) {
    const { execution } = run.steps[id] ?? {};
    const [held] = execution ? yield* executionsSteps(q, [execution]) : [];
    if (!mayWrite(kit, run, id, held)) return "This text can't be written by hand now.";
    const text = kit.steps
      .get(run.definition.steps[id]!.use)!
      .gives.schema.safeParse(storableJson(value));
    if (!text.success) return "The text doesn't fit its form.";
    if (held?.state === "waiting")
      yield* cancelExecutionSteps(q, held.id, "A person wrote the text.", now);
    return put(run, id, {
      ...{ state: "done", by, gives: text.data },
      ...(execution ? { execution } : {}),
    });
  };

/* Security: After an unclear end only a person can say that it worked, and the step keeps who said so. */
export const retry = ({ kit }: With, id: string, by: string, worked?: { gives: unknown }): How =>
  plainly((run) => {
    const row = run.steps[id];
    if (row?.state !== "failed" && row?.state !== "unclear") return "This step didn't fail.";
    const { choice: _choice, reason: _reason, ...rest } = row;
    /* Invariant: An issue's work stays on the account of whoever handed it over. */
    const pays = run.definition.steps[id]!.use === IMPLEMENT ? row.by! : by;
    if (!worked) return put(run, id, { ...rest, state: "ready", by: pays });
    if (row.state !== "unclear") return "Paws knows that this step didn't work.";
    const gives = kit.steps
      .get(run.definition.steps[id]!.use)
      ?.gives.schema.safeParse(storableJson(worked.gives));
    if (!gives?.success) return "The result doesn't fit its form.";
    return put(run, id, { ...rest, state: "done", by, gives: gives.data });
  });

export const close: How = plainly((run) => stopRefusal(run) ?? { ...run, closed: "stopped" });
