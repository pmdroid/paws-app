import {
  isTerminalWorkItemState,
  issueVmWaitKind,
  slotWait,
  WAIT_REASONS,
  type SlotWait,
  type WaitReason,
  type WorkItemState,
} from "../core";
import {
  newestFlowHeadsSteps,
  statusItemsSteps,
  statusRunsSteps,
  syncSteps,
  workflowHeadsSteps,
  workflowWordsSteps,
  type ItemPhaseItem,
  type ItemPhaseSources,
  type NewIssueFact,
  type Q,
  type StatusExecution,
  type StatusItem,
  type StatusRun,
  type StatusRunHead,
  type StatusStep,
  type Steps,
  type WaitRecord,
  type WorkflowStepWords,
} from "../db";
import {
  currentPhasesForItemsSteps,
  type CurrentPhase,
  type ItemVmPhase,
  type PhaseAudience,
} from "./phase";
import {
  detailedStatusOf,
  fixed,
  PLAIN,
  statusOf,
  type Act,
  type DetailedStatus,
  type Numbers,
  type Said,
  type Status,
  type StatusFacts,
  type StepFact,
  type Who,
  type WorkFact,
} from "./status";
import { doneState, ownState, PULL, waitState, type OwnState, type OwnWords } from "./own-words";
import { leavingStatusOf, type LeavingStatus } from "./outside";
import { leavesAsSaid, ruleOf, waitFactOf } from "./waits";

type State = StepFact["state"];
type Flow = Readonly<{
  steps: Readonly<
    Record<
      string,
      Readonly<{
        use: string;
        with: Readonly<Record<string, unknown>>;
        takes: Readonly<Record<string, string | readonly string[]>>;
        when?: string | readonly string[] | undefined;
        optional: boolean;
        title?: string | undefined;
        says?: Readonly<Record<string, string>> | undefined;
      }>
    >
  >;
}>;
type Own = Readonly<Record<"implement" | "closeout" | "pull" | "merge", string>>;
/* Invariant: `FLOW_RULES` of the flows, which lie above this module. */
type FlowRules = Readonly<{
  shipped: Flow;
  blockOf(flow: Flow): Own | null;
  inOrder(flow: Flow): string[];
  begunWork(
    run: Readonly<{
      steps: Readonly<Record<string, Readonly<{ state: State; execution?: string }>>>;
    }>,
    own: Own,
  ): boolean;
}>;
/* Security: Why nobody can press the buttons of a run now, and whether this person may. */
type RunSight = Readonly<{ stopped: string | null; presses: boolean }>;
export type StatusReads = Pick<PhaseAudience, "runnerNames" | "issues" | "accessDetail"> &
  Readonly<{
    flows: FlowRules;
    /* Invariant: `ownWords` of the workflows, which lie above this module. Null when the step can't say this state. */
    words: (state: OwnState, says: Readonly<Record<string, string>> | undefined) => OwnWords | null;
    /* Invariant: How the code host is called. Null without one. */
    codeHost: string | null;
    /* Invariant: The address of a page of the dashboard. */
    path: (page: string) => string;
    viewer: Readonly<{ userId: string | null; admin: boolean }>;
    /* Security: Asked before the words of any run are read. A run that isn't in the answer gives only its meaning. */
    runs: "all" | ((q: Q, runs: readonly StatusRunHead[]) => Steps<ReadonlyMap<string, RunSight>>);
    vms?: (
      q: Q,
      itemIds: readonly string[],
      now: number,
    ) => Steps<ReadonlyMap<string, ItemVmPhase>>;
    /* Invariant: What the plugin calls its step. Without a name the step has the one from the file. */
    titleOf?: (use: string) => string | undefined;
  }>;

export const OWN_TITLES: Readonly<Record<string, string>> = {
  "paws/implement": "Build it",
  "paws/closeout": "Check and review it",
  "paws/pull-request": "Open the pull request",
  "paws/merge": "Merge the commit that passed",
  "paws/decision": "Ask a person",
  "paws/save-work": "Save the work for later",
  "paws/start-work": "Start the coding agent",
  "paws/report": "Keep it as the result",
};

type Work = Readonly<{
  item: ItemPhaseItem;
  facts: StatusItem;
  phase: CurrentPhase;
  sources: ItemPhaseSources;
  /* Invariant: What its virtual machine does, and what went wrong with it while the phase says so. */
  vm?: ItemVmPhase | undefined;
}>;
type Run = Readonly<{
  head: StatusRunHead;
  stored: StatusRun<Flow>;
  sight: RunSight | null;
  words: ReadonlyMap<string, WorkflowStepWords>;
}>;
type Context = Readonly<{ reads: StatusReads; now: number }>;
/* Invariant: The flow that leads the work, whose file can have other words for its steps. */
type Led = Work & Readonly<{ flow: Flow }>;
type Speaks = Pick<StepFact, "ask" | "stuck" | "hold" | "setup" | "sign" | "said">;

const SILENCE: Speaks = {
  ...{ ask: null, stuck: null, hold: null },
  ...{ setup: null, sign: null, said: null },
};
const at = (iso: string | null) => (iso === null ? null : Date.parse(iso));
const sentence = (line: string) => line.slice(0, 1).toUpperCase() + line.slice(1);
const YOU: Who = { kind: "you", name: null };

function adminOf({ reads: { viewer, path } }: Context): { who: Who; act: Act | null } {
  if (!viewer.admin) return { who: { kind: "admin", name: null }, act: null };
  const href = path("/workspace/plugins");
  return { who: YOU, act: { kind: "plugin-settings", label: "Open the plugins", href } };
}

function starterOf(context: Context, { item, facts }: Work) {
  const { issues, viewer, path } = context.reads;
  const you = facts.starter !== null && facts.starter.id === viewer.userId;
  const sees = issues === "all" || issues.has(item.identifier);
  const act: Act = {
    ...{ kind: "open-work", label: "Open the issue" },
    href: path(`/issues/${encodeURIComponent(item.identifier)}`),
  };
  return {
    who: you ? YOU : ({ kind: "starter", name: facts.starter?.name ?? null } as const),
    act: sees && (you || viewer.admin) ? act : null,
  };
}

/* Security: The provider says who has to act. Paws decides who that is and which button they get. */
function vmFailureOf(context: Context, work: Work): Pick<Said, "who" | "act"> {
  const { who, act } = work.vm?.failure ?? {};
  if (!who) return {};
  const admin = adminOf(context);
  const person: Who =
    who === "admin"
      ? admin.who
      : who === "starter"
        ? starterOf(context, work).who
        : { kind: who, name: null };
  const href = context.reads.path("/settings/connections");
  const connections: Act = { kind: "connections", label: "Open your connections", href };
  const acts = { "plugin-settings": admin.act, connections: person === YOU ? connections : null };
  return { who: person, act: act ? acts[act] : null };
}

function numbersOf(fact: Readonly<Record<string, unknown>>): Numbers {
  const { code: _, ...rest } = fact;
  return Object.fromEntries(
    Object.entries(rest).filter(
      (entry): entry is [string, string | number] =>
        typeof entry[1] === "string" || typeof entry[1] === "number",
    ),
  );
}

/* Invariant: What a step of Paws says of itself, in the words of its workflow file where that has some. */
function ownSpeaks(context: Context, { item, flow }: Led, state: OwnState | null) {
  if (!state) return null;
  const file = Object.values(flow.steps).find(({ use }) => use === state.use);
  const words = context.reads.words(state, file?.says);
  if (!words) return null;
  const { issues, codeHost } = context.reads;
  const seen = issues === "all" || issues.has(item.identifier);
  /* Why: Without a name the code host can begin the line. A real name stays as it is written. */
  const begun = (line: string) => (state.facts.host && !codeHost ? sentence(line) : line);
  const { line, outside, outsideFile, facts } = words;
  return {
    ...{ code: `${state.use}.${state.state}`, line: begun(line), facts },
    outside: outside && begun(outside),
    outsideFile: outsideFile && begun(outsideFile),
    ...{ means: words.means, detail: seen && !state.quiet ? (words.detail?.trim() ?? null) : null },
  };
}

/* Invariant: What one saved wait says of the step that it holds. */
function waitSpeaks(
  context: Context,
  work: Led,
  reason: WaitReason,
  row: WaitRecord | undefined,
  text?: string,
  slot?: SlotWait,
): Partial<Speaks> {
  const { accessDetail, runnerNames } = context.reads;
  const fact = slot ?? waitFactOf(row?.detail ?? {});
  const { rule, who } = ruleOf(reason, fact);
  const full = accessDetail && runnerNames === "all";
  const { currentRunId } = work.item;
  const until =
    reason === "usage_pause"
      ? (work.sources.pauses.get(currentRunId ?? "")?.resumeAt ?? row?.deadlineAt)
      : row?.detail.until;
  const state = waitState(reason, fact, row?.detail ?? {}, work.facts, context.reads.codeHost);
  const own = ownSpeaks(context, work, state);
  const ofStep = rule === "step" || who === "outside";
  const means = rule === "person" ? "person" : "waiting";
  const ours = WAIT_REASONS[reason].line;
  /* Invariant: A wait without a line is the step's. When the step has no words for it, the plain line is the only one. */
  const line = (ofStep ? ours : (text ?? (full && row ? row.line : ours))) || PLAIN[means];
  const said: Said = {
    code: own?.code ?? reason,
    line: own?.line ?? sentence(line),
    /* Security: The saved line can name a runner, an issue or a file. The one of its reason is always the same. */
    ...(own
      ? { outside: own.outside, outsideFile: own.outsideFile }
      : { outside: ours && sentence(ours) }),
    facts: { ...(fact ? { ...numbersOf(fact), why: fact.code } : {}), ...own?.facts },
    since: row?.since ?? null,
    until: typeof until === "number" ? until : null,
  };
  if (rule === "setup") return { setup: { ...said, ...adminOf(context) } };
  if (rule === "person")
    return {
      ask: {
        ...{ ...said, answerable: true },
        ...(who === "outside"
          ? { who: { kind: "outside", name: null } as const }
          : starterOf(context, work)),
      },
    };
  if (own) return { said: { ...said, means: "waiting" } };
  const starting = issueVmWaitKind(slot ?? slotWait(row?.detail.slot)) === "starting";
  return { hold: { ...said, means: starting ? "working" : "waiting" } };
}

/* Invariant: The waits that hold the work now. The scheduler's own one is in the phase, and `item_clock` only counts time. */
const waitsOf = ({ facts }: Work) =>
  facts.waits.filter(
    ({ reason, detail }) =>
      reason !== "item_clock" && detail.pausedAt === undefined && detail.scheduler !== true,
  );

function questionOf(context: Context, work: Work): StepFact["ask"] {
  const { facts, item, phase, sources } = work;
  const who = starterOf(context, work);
  const line = who.who === YOU ? "Waiting for your answer" : "Waiting for an answer";
  const asked = { line, outside: "Waiting for an answer" };
  const open = facts.questions.find(({ status }) => status === "open");
  const seen = context.reads.issues === "all" || context.reads.issues.has(item.identifier);
  if (open)
    return {
      ...{ code: "question", ...asked, ...who, since: open.createdAt, answerable: true },
      detail: seen ? open.body : null,
    };
  if (item.state !== "awaiting_input") {
    const setup = sources.setupHolds.get(item.id);
    if (!setup || setup.workspacePays || setup.reason === "no-runner") return null;
    if (!phase.code.startsWith("setup_")) return null;
    const asks = fixed("Waiting for its starter to sign in");
    return {
      ...{ code: phase.code, ...asks, ...(who.who === YOU ? { line: phase.text } : {}) },
      ...{ ...who, since: setup.since, answerable: true },
    };
  }
  const since = at(phase.since);
  return facts.questions.length
    ? {
        code: "question_queued",
        ...fixed("Its question waits until another one is answered"),
        ...{ since, answerable: false },
      }
    : { code: "awaiting_input", ...asked, ...who, since, answerable: true };
}

/* Invariant: What is known of the work itself, for the one of Paws' four steps that it is at. */
function workSpeaks(context: Context, work: Led, use: string): Speaks {
  const { item, phase, sources } = work;
  const { code, kind, text } = phase;
  const since = at(phase.since);
  const ofVm = code.startsWith("issue_vm_") ? work.vm?.outside : undefined;
  const outside = leavesAsSaid(code) ? sentence(ofVm ?? text) : null;
  const ask = questionOf(context, work);
  if (item.state === "failed")
    return {
      ...{ ...SILENCE, ask },
      stuck: { code, line: text, outside, since, ...starterOf(context, work) },
    };
  if (item.state === "awaiting_input") return { ...SILENCE, ask };
  if (item.state === "paused" || item.state === "manual")
    return { ...SILENCE, ask, hold: { code, line: text, outside, since, means: "waiting" } };
  const doing = ownState(item.state, work.facts, use, code, context.reads.codeHost);
  const own = ownSpeaks(context, work, doing);
  /* Invariant: Paws asked the code host for the pull request or for the merge, and this goes on without the work's own job. */
  const calls =
    item.state === "merge_queue" &&
    (use === PULL ? work.facts.publishes : doing?.state !== "running");
  /* Why: A wait for the code host was over when the call went out. */
  const passed = calls && doing?.state !== "confirming";
  const rows = waitsOf(work).filter(({ reason }) => {
    const { rule, who } = ruleOf(reason, null);
    return !passed || (rule !== "step" && who !== "outside");
  });
  const slot = sources.holds.get(item.id)?.slot;
  const spoken: Partial<Speaks>[] = rows.map((row) => waitSpeaks(context, work, row.reason, row));
  const said = { code, line: sentence(text), outside, since } as const;
  const setup = sources.setupHolds.get(item.id);
  if (code.startsWith("setup_") && setup) {
    const { who } = adminOf(context);
    if (code === "setup_workspace-key") spoken.push({ hold: { ...said, means: "waiting", who } });
    else if (setup.workspacePays || setup.reason === "no-runner")
      spoken.push({ setup: { ...said, ...adminOf(context) } });
  } else if (code === "issue_vm_failed")
    spoken.push({ hold: { ...said, ...vmFailureOf(context, work), means: "waiting" } });
  else if (code.startsWith("issue_vm_")) spoken.push({ hold: { ...said, means: "working" } });
  else if (Object.hasOwn(WAIT_REASONS, code)) {
    const reason = code as WaitReason;
    const held = work.facts.waits.find((row) => row.reason === reason);
    const now = waitSpeaks(
      ...([context, work, reason, held, text] as const),
      reason === "slot" ? slot : undefined,
    );
    if (!rows.some((row) => row.reason === reason))
      spoken.push(now.hold ? { hold: { ...now.hold, since: now.hold.since ?? since } } : now);
  } else if (item.state === "queued" && kind === "waiting") {
    const position = code === "runner_queue" ? sources.positions.get(item.id) : undefined;
    const facts: Numbers = {
      ...(slot && code === "runner_wait" ? { ...numbersOf(slot), why: slot.code } : {}),
      ...(position === undefined ? {} : { ahead: position - 1 }),
    };
    const starting = code === "runner_wait" && issueVmWaitKind(slot) === "starting";
    spoken.push({ hold: { ...said, facts, means: starting ? "working" : "waiting" } });
  } else if (!rows.length && item.state === "merge_queue") {
    spoken.push(
      own && (kind === "working" || calls)
        ? { said: { ...own, since, means: own.means === "waiting" ? "waiting" : "working" } }
        : {
            hold: { code: "merge_turn", ...fixed("Waiting for its merge turn"), means: "waiting" },
          },
    );
  } else if (!rows.length) {
    /* Invariant: An agent's turn owes a sign. What waits for something known owes none. */
    const sign = { at: at(phase.lastSignalAt), late: kind === "unknown" };
    spoken.push(
      kind === "unknown"
        ? { sign }
        : {
            said: {
              ...{ ...said, ...own },
              means: (own?.means ?? kind) === "waiting" ? "waiting" : "working",
            },
            sign,
          },
    );
  }
  const first = <K extends keyof Speaks>(key: K) => spoken.find((one) => one[key])?.[key] ?? null;
  return {
    ...{ ask: ask ?? first("ask"), stuck: null, hold: first("hold") },
    ...{ setup: first("setup"), sign: first("sign"), said: first("said") },
  } as Speaks;
}

type Says = NonNullable<WorkflowStepWords["says"]>;
const sayingOf = (use: string, { state, line, outside, outsideFile, facts, detail }: Says) =>
  ({ code: `${use}.${state}`, line, outside, outsideFile, facts, detail }) as const;
function saidOf(use: string, says: Says | null, since: number | null): StepFact["said"] {
  if (says === null || says.means === "person" || says.means === "problem") return null;
  const { means, until, saidAt } = says;
  return {
    ...{ ...sayingOf(use, says), since: says.since ?? since, until, means },
    signalAt: saidAt,
  };
}

/* Invariant: What Paws knows of a step that runs as an execution, with what the step says itself. */
function executionSpeaks(
  { now }: Context,
  use: string,
  execution: StatusExecution,
  says: Says | null,
): Partial<Speaks> {
  const { state, starts, errors, reason, nextAt, lease, createdAt, deadlineAt } = execution;
  const word = (code: string, line: string) =>
    ({ code, ...fixed(line), detail: reason, since: createdAt }) as const;
  const said = saidOf(use, says, createdAt);
  if (state === "waiting") {
    if (execution.setupSince !== null) return {};
    if (starts === 0)
      return { hold: { ...word("step_queued", "Waiting to start"), means: "waiting" } };
    const until = nextAt;
    if (errors > 0)
      return { hold: { ...word("step_retry", "Waiting to try again"), until, means: "waiting" } };
    if (said) return { said: { ...said, until: said.until ?? until } };
    return { said: { ...word("step_look", "Waiting to look again"), until, means: "waiting" } };
  }
  if (state === "working")
    return {
      ...{
        said,
        sign: { at: lease?.lastSignalAt ?? createdAt, late: !lease || lease.until < now },
      },
    };
  if (state === "away")
    return {
      ...{ said, sign: { at: createdAt, late: deadlineAt !== null && deadlineAt < now } },
    };
  return state === "stopping"
    ? { said: { ...word("step_stopping", "Stopping"), means: "working" } }
    : {};
}

/* Invariant: Who has to act on a problem, in the words of the step. Paws knows who that is for this person, and where it leads. */
function problemSpeaks(
  context: Context,
  work: Work | null,
  use: string,
  says: Says,
  person: Readonly<{ who: Who; act: Act | null }>,
): Omit<Said, "since"> {
  const admin = adminOf(context);
  const whoOf = (): Who => {
    if (says.who === "admin") return admin.who;
    if (says.who === "starter" && work) return starterOf(context, work).who;
    return says.who === "outside" ? { kind: "outside", name: null } : person.who;
  };
  const who = whoOf();
  const connections: Act = {
    ...{ kind: "connections", label: "Open your connections" },
    href: context.reads.path("/settings/connections"),
  };
  const acts = { "plugin-settings": admin.act, connections: who === YOU ? connections : null };
  const act = says.act === null || says.act === "open-run" ? person.act : acts[says.act];
  return { ...sayingOf(use, says), who, act };
}

const DECISION = "paws/decision";
function flowSpeaks(
  context: Context,
  { head, sight }: Run,
  work: Work | null,
  use: string,
  { state, reason, execution, setupSince }: StatusStep,
  says: Says | null,
): Speaks {
  const presses = sight?.presses ?? false;
  const team = { kind: "team", name: head.team } as const;
  const act: Act = {
    ...{ kind: "open-run", label: "Open the run" },
    href: context.reads.path(`/workflows/runs/${encodeURIComponent(head.id)}`),
  };
  const person = {
    who: head.team === null && work ? starterOf(context, work).who : presses ? YOU : team,
    act: presses ? act : null,
  };
  if (state === "asking") {
    const word =
      use === DECISION
        ? { code: "decision", ...fixed("Waiting for a decision") }
        : says?.means === "person"
          ? sayingOf(use, says)
          : { code: "machine", ...fixed("Waiting for a person to allow its virtual machine") };
    const stopped = sight?.stopped ?? null;
    return {
      ...SILENCE,
      ask: { ...word, ...person, answerable: stopped === null },
      hold:
        stopped === null
          ? null
          : { code: "team_access", line: stopped, who: adminOf(context).who, means: "waiting" },
    };
  }
  const since = execution?.endedAt ?? null;
  const problem = says?.means === "problem" ? says : null;
  if (state === "failed" && problem)
    return {
      ...SILENCE,
      stuck: { ...problemSpeaks(context, work, use, problem, person), since },
    };
  if (state === "failed" || state === "unclear" || state === "skipped")
    return {
      ...SILENCE,
      stuck: {
        ...{ code: state, ...fixed(state === "failed" ? "Failed" : "Nobody knows how it ended") },
        ...{ ...person, detail: reason ?? null, since },
      },
    };
  if (state === "done" && says) return { ...SILENCE, said: saidOf(use, says, since) };
  if (state !== "ready" && state !== "running") return SILENCE;
  const held = setupSince ?? execution?.setupSince ?? null;
  const missing = { code: "plugin_missing", ...fixed("Its plugin is not set up"), since: held };
  return {
    ...SILENCE,
    setup: held === null ? null : { ...missing, ...adminOf(context) },
    ...(state === "running" && execution ? executionSpeaks(context, use, execution, says) : {}),
  };
}

const states = (own: Own, [a, b, c, d]: readonly [State, State, State, State]) =>
  new Map<string, State>([
    [own.implement, a],
    [own.closeout, b],
    [own.pull, c],
    [own.merge, d],
  ]);

const STAYS = new Set<string>(["recovering", "awaiting_input", "failed", "paused", "manual"]);
/* Why: The run takes in where its work is a moment later, so the work itself says it. */
function placedStates({ reads }: Context, work: Work, own: Own, rows: StatusRun<Flow>["steps"]) {
  const row = (id: string): State => rows[id]?.state ?? "open";
  const { state } = work.item;
  const steps = Object.fromEntries(
    Object.entries(rows).map(([id, { execution, ...one }]) => [
      id,
      { state: one.state, ...(execution ? { execution: execution.id } : {}) },
    ]),
  );
  if (isTerminalWorkItemState(state) || STAYS.has(state) || !reads.flows.begunWork({ steps }, own))
    return states(own, [row(own.implement), row(own.closeout), row(own.pull), row(own.merge)]);
  const held = (id: string): State =>
    row(id) === "running" || row(id) === "done" ? row(id) : "open";
  if (state === "merge_queue")
    return states(own, ["done", "done", held(own.pull), held(own.merge)]);
  return state === "verifying"
    ? states(own, ["done", "running", "open", "open"])
    : states(own, ["running", "open", "open", "open"]);
}

/* Invariant: What one of Paws' four steps came to, once it is done. */
function resultOf(context: Context, work: Led, use: string): StepFact["said"] {
  const own = ownSpeaks(context, work, doneState(work.facts, work.item.state, use));
  return own && { ...own, means: "result" };
}

const WORK_STATE: Readonly<Record<WorkItemState, WorkFact["state"]>> = {
  planning: "planned",
  proposed: "planned",
  queued: "active",
  running: "active",
  recovering: "active",
  awaiting_input: "active",
  verifying: "active",
  merge_queue: "active",
  paused: "paused",
  manual: "manual",
  failed: "failed",
  completed: "completed",
  merged: "merged",
  cancelled: "cancelled",
};

/* Invariant: What a start waits for that needs the tracker issue first. */
export function newIssueLine({ state, label, reason }: NewIssueFact): string {
  const place = label ?? "its tracker";
  if (state === "lost") return `Paws can't find the issue that it made in ${place}`;
  if (state === "stopped") return reason!;
  return reason === null
    ? `Creating the issue in ${place}`
    : `Waiting to create the issue in ${place}: ${reason}`;
}

function issueSpeaks(context: Context, work: Work): Pick<StatusFacts["work"] & {}, "ask" | "hold"> {
  const { newIssue } = work.facts;
  if (newIssue === null) return { ask: null, hold: null };
  const { state, reason, since, nextAt } = newIssue;
  const line = newIssueLine(newIssue);
  if (state === "creating")
    return {
      ask: null,
      hold:
        reason === null
          ? { code: "issue_creating", ...fixed(line), since }
          : {
              ...{ code: "issue_retry", line, since, until: nextAt },
              outside: newIssueLine({ ...newIssue, reason: null }),
            },
    };
  const said =
    state === "lost"
      ? { code: "issue_lost", ...fixed(line) }
      : { code: "issue_stopped", line, outside: "Could not start yet" };
  return { hold: null, ask: { ...said, ...starterOf(context, work), since } };
}

function workFact(context: Context, work: Led): StatusFacts["work"] {
  const { item, phase } = work;
  const state = WORK_STATE[item.state];
  const since = state === "planned" ? item.createdAt : (item.stateSince ?? item.createdAt);
  /* Invariant: The work of a split issue is over, and the issue goes on until its sub-issues are merged. */
  if (state === "completed" && work.facts.parts) {
    const hold = { code: "sub_issues", ...fixed("Waiting for its sub-issues"), since };
    return { state, since, ask: null, hold };
  }
  if (state !== "planned") return { state, since, ask: null, hold: null };
  const spoken = waitsOf(work).map((row) => waitSpeaks(context, work, row.reason, row));
  const held = spoken.find(({ hold, said }) => hold ?? said);
  const issue = issueSpeaks(context, work);
  return {
    ...{ state, since: at(phase.since) ?? since },
    ask: questionOf(context, work) ?? issue.ask ?? spoken.find(({ ask }) => ask)?.ask ?? null,
    hold: issue.hold ?? held?.hold ?? held?.said ?? null,
  };
}

function factsOf(context: Context, found: Work | null, run: Run | null): StatusFacts {
  const { flows } = context.reads;
  const definition = run?.stored.definition ?? flows.shipped;
  const work = found && { ...found, flow: definition };
  const rows = run?.stored.steps ?? {};
  const own = flows.blockOf(definition);
  const placed = run && work && own ? placedStates(context, work, own, rows) : null;
  const live = work !== null && WORK_STATE[work.item.state] !== "planned";
  const speaking = live && !isTerminalWorkItemState(work.item.state) && own !== null;
  const order = own ? [own.implement, own.closeout, own.pull, own.merge] : [];
  const there = order.find((id) => placed?.get(id) === "running");
  /* Why: Between two of the four another step can hold the next one. A question or a failure of the work must show also then,
   * and so must work that goes on after its run was stopped. */
  const needed = run?.head.closed || work?.item.state === "failed" || work?.facts.questions.length;
  const speaker = speaking
    ? (there ?? (needed ? order.find((id) => placed?.get(id) !== "done") : undefined))
    : undefined;
  const ended = (run && run.head.endedAt !== null) || work?.item.state === "cancelled";
  const rounds = work?.facts.rounds ?? [];
  const fixing = rounds.some(({ endedAt }) => endedAt === null);
  const tries = (fixing && work?.facts.tries) || null;

  /* Invariant: Nobody guesses a step. Work shows the built-in flow only before it starts, and its run after that. */
  const ids = run === null && live ? [] : flows.inOrder(definition);
  const steps = ids.map((id): StepFact => {
    const { use, optional, title } = definition.steps[id]!;
    const words = run?.words.get(id);
    const row: StatusStep = rows[id] ?? { state: "open", execution: null };
    const state = id === speaker ? "running" : (placed?.get(id) ?? row.state);
    const number = row.execution?.number ?? 1;
    const over = state === "done" || state === "skipped";
    const plugin = use.split("/")[0]!;
    const named = words?.title ?? OWN_TITLES[use] ?? context.reads.titleOf?.(use);
    const reopened = own
      ? ((id === own.implement || id === own.closeout) && rounds.length > 0) ||
        (id === own.pull && rounds.length > 0 && work?.facts.pull === "open")
      : false;
    return {
      ...{ id, state, optional, closed: !!ended && id !== speaker },
      title: title ?? named ?? id,
      titles: { outside: named ?? "Step", outsideFile: title ?? null },
      plugin: plugin === "paws" ? null : plugin,
      again:
        !over &&
        (reopened || number > 1 || (row.execution !== null && ["open", "ready"].includes(state))),
      tries:
        id === own?.implement && !over && tries?.round
          ? tries
          : number > 1
            ? { round: number, most: null }
            : null,
      since: row.execution?.createdAt ?? null,
      ...(id === speaker
        ? workSpeaks(context, work!, use)
        : work && state === "done" && order.includes(id)
          ? { ...SILENCE, said: resultOf(context, work, use) }
          : run
            ? flowSpeaks(context, run, work, use, { ...row, state }, words?.says ?? null)
            : SILENCE),
    };
  });
  return {
    work: work && workFact(context, work),
    run: run && {
      id: run.head.id,
      ended: run.head.closed ?? (run.head.endedAt === null ? null : "done"),
      endedAt: run.head.endedAt,
    },
    seesRun: run === null || run.sight !== null,
    steps,
    rounds: rounds.map(({ reason, round, endedAt, outcome }) => ({
      ...{ cause: reason, round, outcome },
      most: endedAt === null ? (tries?.most ?? null) : null,
    })),
  };
}

const SEES_ALL: RunSight = { stopped: null, presses: false };

/* Security: Who may see which run is asked between its place and its words. */
function* factsSteps(
  q: Q,
  asked: Readonly<{ items: readonly string[]; runs: readonly string[] }>,
  context: Context,
): Steps<{ items: Map<string, StatusFacts>; runs: Map<string, StatusFacts> }> {
  const { reads, now } = context;
  const named = asked.runs.length ? yield* workflowHeadsSteps(q, asked.runs) : [];
  const newest = yield* newestFlowHeadsSteps(q, [
    ...new Set([...asked.items, ...named.flatMap(({ itemId }) => itemId ?? [])]),
  ]);
  const heads = new Map([...newest.values(), ...named].map((head) => [head.id, head]));
  const sights =
    reads.runs === "all"
      ? new Map([...heads.keys()].map((id) => [id, SEES_ALL]))
      : yield* reads.runs(q, [...heads.values()]);
  const seen = [...heads.keys()].filter((id) => sights.has(id));
  const ofSeen = named.flatMap(({ id, itemId }) => (sights.has(id) && itemId ? [itemId] : []));
  const itemIds = [...new Set([...asked.items, ...ofSeen])];
  const { phases: sources, items } = yield* statusItemsSteps(q, itemIds, now);
  const stored = yield* statusRunsSteps<Flow>(q, [...heads.keys()], seen);
  const words = yield* workflowWordsSteps(q, seen);

  const queued = sources.items.filter(
    ({ id, state }) => state === "queued" && !sources.setupHolds.has(id),
  );
  const vms = reads.vms
    ? yield* reads.vms(
        q,
        queued.map(({ id }) => id),
        now,
      )
    : new Map<string, ItemVmPhase>();
  const phases = new Map<string, CurrentPhase>();
  const { runnerNames, issues, accessDetail } = reads;
  for (const workspaceId of new Set(sources.items.map((item) => item.workspaceId))) {
    const audience: PhaseAudience = { workspaceId, runnerNames, issues, accessDetail };
    const found = yield* currentPhasesForItemsSteps(q, sources, now, audience, (_, id) =>
      syncSteps(() => vms.get(id) ?? null),
    );
    for (const [id, { currentPhase }] of found) phases.set(id, currentPhase);
  }

  const works = new Map<string, Work>();
  for (const item of sources.items) {
    const facts = items.get(item.id);
    const phase = phases.get(item.id);
    if (facts && phase) works.set(item.id, { item, facts, phase, sources, vm: vms.get(item.id) });
  }
  const runOf = (head: StatusRunHead | undefined): Run | null => {
    const found = head && stored.get(head.id);
    return found
      ? {
          ...{ head, stored: found, sight: sights.get(head.id) ?? null },
          words: words.get(head.id) ?? new Map(),
        }
      : null;
  };
  /* Why: Work whose newest run was replaced waits for its parent, and gets a run of its own then. */
  const leads = (itemId: string) => {
    const head = newest.get(itemId);
    return head?.closed === "replaced" ? undefined : head;
  };
  const ofItems = asked.items.flatMap((id) => {
    const work = works.get(id);
    return work ? [[id, factsOf(context, work, runOf(leads(id)))] as const] : [];
  });
  const ofRuns = named.flatMap((head) => {
    const run = runOf(head);
    if (!run || run.sight === null) return [];
    /* Why: An older run of the same work is over, and the work goes on in the newest one. */
    const work = head.itemId !== null && leads(head.itemId)?.id === head.id;
    return [[head.id, factsOf(context, (work && works.get(head.itemId!)) || null, run)] as const];
  });
  return { items: new Map(ofItems), runs: new Map(ofRuns) };
}

const all = <T>(facts: ReadonlyMap<string, StatusFacts>, as: (facts: StatusFacts) => T) =>
  new Map([...facts].map(([id, one]) => [id, as(one)]));

/* Security: The caller asks only for work that this person may see. */
export function* itemStatusesSteps(
  q: Q,
  ids: readonly string[],
  now: number,
  reads: StatusReads,
): Steps<Map<string, Status>> {
  return all((yield* factsSteps(q, { items: ids, runs: [] }, { reads, now })).items, statusOf);
}

export function* itemDetailedStatusesSteps(
  q: Q,
  ids: readonly string[],
  now: number,
  reads: StatusReads,
): Steps<Map<string, DetailedStatus>> {
  const { items } = yield* factsSteps(q, { items: ids, runs: [] }, { reads, now });
  return all(items, detailedStatusOf);
}

/* Invariant: A run that this person may not see isn't in the answer. */
export function* runStatusesSteps(
  q: Q,
  ids: readonly string[],
  now: number,
  reads: StatusReads,
): Steps<Map<string, DetailedStatus>> {
  const { runs } = yield* factsSteps(q, { items: [], runs: ids }, { reads, now });
  return all(runs, detailedStatusOf);
}

/* Security: What a place outside is told comes from what nobody in particular may see: no name of a runner or an issue, no person
 * and no button. So whoever asks can't widen it. */
export type LeavingReads = Pick<StatusReads, "flows" | "words" | "codeHost" | "vms" | "titleOf">;
const NOBODY = {
  ...{ runnerNames: new Set<string>(), issues: new Set<string>(), accessDetail: false },
  ...{ viewer: { userId: null, admin: false }, runs: "all" as const, path: () => "" },
};

export function* itemLeavingStatusesSteps(
  q: Q,
  ids: readonly string[],
  now: number,
  reads: LeavingReads,
): Steps<Map<string, LeavingStatus>> {
  const context = { reads: { ...reads, ...NOBODY }, now };
  const { items } = yield* factsSteps(q, { items: ids, runs: [] }, context);
  return new Map([...items].map(([id, facts]) => [id, leavingStatusOf(facts)]));
}
