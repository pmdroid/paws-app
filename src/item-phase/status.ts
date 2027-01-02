/* Invariant: What one piece of work looks like, worked out from facts that were read before. It has no clock and no database, and
 * it only tells people. Nothing in Paws may decide from it. */
export const MEANINGS = [
  "not_started",
  "waiting",
  "working",
  "person",
  "paused",
  "failed",
  "done",
  "cancelled",
  "unknown",
] as const;
export type Means = (typeof MEANINGS)[number];
export type Numbers = Readonly<Record<string, string | number>>;
export type Who = Readonly<{
  kind: "you" | "starter" | "team" | "admin" | "outside";
  name: string | null;
}>;
export type Act = Readonly<{ kind: string; label: string; href: string }>;
export type Outcome = "merged" | "completed" | "cancelled" | "failed";

/* Invariant: One thing that is known, in the words of whoever knows it. `detail` is free text and only for the detailed status. */
export type Said = Readonly<{
  code: string;
  line: string;
  /* Security: What may leave Paws in place of `line`, with only counts and public names in it. `outsideFile` are the words of the
   * workflow file, which an admin allows apart. Without `outside` a place gets the plain line of the meaning. */
  outside?: string | null;
  outsideFile?: string | null;
  facts?: Numbers;
  detail?: string | null;
  who?: Who | null;
  act?: Act | null;
  since?: number | null;
  until?: number | null;
}>;

export type StepFact = Readonly<{
  id: string;
  title: string;
  /* Security: The name of a step in a workflow file never leaves Paws, and its title there only when an admin allows it. */
  titles?: Readonly<{ outside: string; outsideFile: string | null }>;
  plugin: string | null;
  state: "open" | "ready" | "running" | "asking" | "done" | "skipped" | "failed" | "unclear";
  optional: boolean;
  /* Invariant: Its run ended before the step did. Nobody can act on it, and it owes no sign. */
  closed: boolean;
  /* Invariant: The step ran before and was opened again. */
  again: boolean;
  /* Invariant: Which try this is, and after how many Paws stops. Null for a step that has no tries. */
  tries: Readonly<{ round: number; most: number | null }> | null;
  /* Invariant: A question to a person. Without `answerable` nobody can answer it yet, and then whatever holds it shows. */
  ask: (Said & Readonly<{ answerable: boolean }>) | null;
  /* Invariant: The step failed or nobody knows how it ended, and it goes on only when a person presses Retry. */
  stuck: Said | null;
  /* Invariant: Paws itself keeps the step back. `working` is only for a machine that is being made for it. */
  hold: (Said & Readonly<{ means: "waiting" | "working" }>) | null;
  /* Invariant: The plugin of the step isn't there or isn't set up, which only an admin can change. */
  setup: Said | null;
  /* Invariant: The last sign of the step and whether the next one is late. Null for a step that owes none, as in a planned wait. */
  sign: Readonly<{ at: number | null; late: boolean }> | null;
  /* Invariant: What the step said of itself, and when it last did. A result counts only once the step is done. */
  said:
    | (Said & Readonly<{ means: "waiting" | "working" | "result"; signalAt?: number | null }>)
    | null;
  since: number | null;
}>;

export type WorkFact = Readonly<{
  state: "planned" | "active" | "paused" | "manual" | "failed" | Exclude<Outcome, "failed">;
  since: number | null;
  /* Invariant: What planned work waits for before any step of it begins, or completed work after all of them. */
  ask: Said | null;
  hold: Said | null;
}>;

export type StatusFacts = Readonly<{
  /* Invariant: Null for a run that belongs to no piece of work. */
  work: WorkFact | null;
  /* Invariant: Null for work that has not started, or that ended before each work had a run. */
  run: Readonly<{
    id: string;
    ended: "done" | "stopped" | "replaced" | null;
    endedAt: number | null;
  }> | null;
  /* Security: False for a person who may see the work and not its run. */
  seesRun: boolean;
  /* Invariant: In the order of the file. */
  steps: readonly StepFact[];
  rounds: readonly FixRoundLine[];
}>;

export type FixRoundLine = Readonly<{
  cause: "findings" | "ci" | "review" | "conflict" | "suggested" | "follow_up";
  round: number;
  most: number | null;
  outcome: "fixed" | "not_fixed" | "asked" | "abandoned" | null;
}>;

type Shown = Readonly<{
  means: Means;
  code: string;
  line: string;
  facts: Numbers;
  who: Who | null;
  act: Act | null;
  since: string | null;
  until: string | null;
  lastSignalAt: string | null;
}>;
export type StepLine = Shown &
  Readonly<{
    id: string;
    title: string;
    plugin: string | null;
    optional: boolean;
    again: boolean;
    tries: Readonly<{ round: number; most: number | null }> | null;
    /* Invariant: The step waits for an answer, also while something else holds it. */
    asks: boolean;
    /* Invariant: A sign that the step owes is late. */
    silent: boolean;
  }>;
export type Status = Shown &
  Readonly<{
    /* Invariant: How the work ended. `merged` stays while later steps still run or failed. */
    outcome: Outcome | null;
    /* Invariant: The step that the line speaks of. Null when it speaks of the work as a whole. */
    step: Readonly<{
      run: string | null;
      id: string;
      title: string;
      plugin: string | null;
    }> | null;
    steps: readonly StepLine[];
    /* Invariant: How many of the steps above are silent. */
    silent: number;
  }>;
export type DetailedStatus = Status &
  Readonly<{ detail: string | null; rounds: readonly FixRoundLine[] }>;

/* Invariant: The line for somebody who may not see what the steps say. */
export const PLAIN: Readonly<Record<Means, string>> = {
  not_started: "Not started",
  waiting: "Waiting",
  working: "Working",
  person: "Waiting for a person",
  paused: "Paused",
  failed: "Failed",
  done: "Done",
  cancelled: "Cancelled",
  unknown: "No sign of it lately",
};

/* Security: Only for a sentence of Paws that names nobody and nothing of the workspace. */
export const fixed = (line: string) => ({ line, outside: line });

type Judged = Said & Readonly<{ means: Means; signalAt?: number | null }>;
const judged = (means: Means, said: Said): Judged => ({ ...said, means });
const plain = (means: Means, code: string, since: number | null = null): Judged => ({
  ...{ means, code, ...fixed(PLAIN[means]), since },
});

/* Invariant: The first that fits speaks for an open step. */
function openStep(step: StepFact): Judged {
  const { ask, stuck, hold, setup, sign, said, since } = step;
  if (ask?.answerable) return judged("person", ask);
  if (stuck) return judged("failed", stuck);
  if (hold) return hold;
  if (setup) return judged("person", setup);
  if (sign?.late)
    return {
      ...{ means: "unknown", code: "no_activity", ...fixed("No current activity reported") },
      signalAt: sign.at,
    };
  if (said && said.means !== "result")
    return { ...said, means: said.means, signalAt: sign?.at ?? said.signalAt ?? null };
  if (ask) return { ...ask, means: "waiting", who: null, act: null };
  if (step.state === "ready") return plain("waiting", "ready", since);
  return { ...plain("working", "running", since), ...fixed("Running"), signalAt: sign?.at ?? null };
}

const SKIPPED = { ...plain("cancelled", "skipped"), ...fixed("Skipped") };
function judge(step: StepFact): Judged {
  const { state, closed, said, stuck, since } = step;
  switch (state) {
    case "open":
      return closed ? SKIPPED : plain("not_started", "open");
    case "done":
      return said?.means === "result" ? judged("done", said) : plain("done", "done", since);
    case "skipped":
      return { ...SKIPPED, detail: stuck?.detail };
    case "failed":
    case "unclear":
      return closed && stuck
        ? { ...judged("failed", stuck), who: null, act: null }
        : openStep(step);
    default:
      return closed ? { ...plain("cancelled", "stopped"), ...fixed("Stopped") } : openStep(step);
  }
}

export const iso = (at: number | null | undefined) =>
  at == null ? null : new Date(at).toISOString();
const shown = (now: Judged): Shown => ({
  ...{ means: now.means, code: now.code, line: now.line, facts: now.facts ?? {} },
  ...{ who: now.who ?? null, act: now.act ?? null },
  ...{ since: iso(now.since), until: iso(now.until) },
  lastSignalAt: iso(now.signalAt === undefined ? now.since : now.signalAt),
});

const isOpen = ({ state, closed }: StepFact) =>
  !closed && !["open", "done", "skipped"].includes(state);
const isSilent = (step: StepFact, now: Judged) => isOpen(step) && now.means === "unknown";
const lineOf = (step: StepFact, now: Judged): StepLine => ({
  ...shown(now),
  ...{ id: step.id, title: step.title, plugin: step.plugin, optional: step.optional },
  ...{ again: step.again, tries: step.tries },
  ...{ asks: isOpen(step) && step.ask !== null, silent: isSilent(step, now) },
});

const ORDER: readonly Means[] = ["person", "failed", "working", "unknown", "waiting"];
type Found = Readonly<{ step: StepFact; now: Judged }>;

/* Invariant: The open step that the status speaks of. Of two with the same rank the first in the file wins, and an optional step
 * that failed holds nothing up, so it is never the one. */
function headlineOf(steps: readonly Found[]): Found | null {
  const open = steps.filter(
    ({ step }) => isOpen(step) && !(step.optional && step.state === "failed"),
  );
  for (const means of ORDER) {
    const first = open.find(({ now }) => now.means === means);
    if (first) return first;
  }
  return null;
}

const OVER = {
  merged: { means: "done", code: "merged", ...fixed("Merged") },
  completed: { means: "done", code: "completed", ...fixed("Completed") },
  cancelled: { means: "cancelled", code: "cancelled", ...fixed("Cancelled") },
} as const;
const ENDED = {
  done: OVER.completed,
  stopped: { means: "cancelled", code: "stopped", ...fixed("Stopped") },
  replaced: { means: "cancelled", code: "replaced", ...fixed("Replaced by a newer run") },
} as const;

/* Invariant: What the work as a whole says before any step of it does. Null when the steps speak. */
function wholeOf({ work, run, steps }: StatusFacts): Judged | null {
  const over = run === null || run.ended !== null;
  if (work) {
    const { state, since } = work;
    if (state === "completed" && work.hold) return judged("waiting", work.hold);
    if (state === "cancelled" || ((state === "merged" || state === "completed") && over))
      return { ...OVER[state], since };
    if (state === "paused") return plain("paused", "paused", since);
    if (state === "manual")
      return { ...plain("paused", "manual", since), ...fixed("Handed over for manual work") };
  } else if (run && run.ended !== null) return { ...ENDED[run.ended], since: run.endedAt };
  const begun = steps.some(({ state, closed }) => !closed && state !== "open" && state !== "ready");
  if (begun || (work && work.state !== "planned")) return null;
  if (work?.ask) return judged("person", work.ask);
  if (work?.hold) return judged("waiting", work.hold);
  if (!work && steps.some(({ state }) => state === "ready")) return null;
  return plain("not_started", "not_started", work?.since ?? null);
}

const OUTCOMES: readonly string[] = ["merged", "completed", "cancelled", "failed"];
function outcomeOf({ work, run }: StatusFacts, head: Found | null): Outcome | null {
  if (work) return !work.hold && OUTCOMES.includes(work.state) ? (work.state as Outcome) : null;
  if (run?.ended) return run.ended === "done" ? "completed" : "cancelled";
  return head?.now.means === "failed" ? "failed" : null;
}

export function resolve(facts: StatusFacts) {
  const steps = facts.steps.map((step): Found => ({ step, now: judge(step) }));
  const whole = wholeOf(facts);
  const head = whole ? null : headlineOf(steps);
  const since = facts.work?.since ?? null;
  const now =
    whole ??
    head?.now ??
    (facts.work?.state === "failed"
      ? { ...plain("failed", "failed", since), ...fixed("Work stopped") }
      : facts.run === null
        ? { ...plain("unknown", "no_run", since), ...fixed("Its workflow run is missing") }
        : /* Why: Between two steps nothing is open until the run takes in what just ended. */
          plain("waiting", "between_steps", since));
  return { steps, head, now, outcome: outcomeOf(facts, head) };
}

/* Security: Somebody who may not see the run gets what the work means, without a word, a number or a name from its steps. */
export const withoutRun = ({ means }: Judged): Judged => ({
  ...plain(means, means),
  signalAt: null,
});

export function statusOf(facts: StatusFacts): Status {
  const { steps, head, now, outcome } = resolve(facts);
  const { run, seesRun } = facts;
  const lines = seesRun ? steps.map((one) => lineOf(one.step, one.now)) : [];
  const step = seesRun ? head?.step : undefined;
  return {
    ...shown(head && !seesRun ? withoutRun(now) : now),
    outcome,
    step: step
      ? { run: run?.id ?? null, id: step.id, title: step.title, plugin: step.plugin }
      : null,
    steps: lines,
    silent: lines.filter(({ silent }) => silent).length,
  };
}

/* Invariant: The status of the overview, with the free text and every fix round. */
export function detailedStatusOf(facts: StatusFacts): DetailedStatus {
  const { head, now } = resolve(facts);
  const hidden = head !== null && !facts.seesRun;
  return {
    ...statusOf(facts),
    detail: hidden ? null : (now.detail ?? null),
    rounds: facts.seesRun ? facts.rounds : [],
  };
}
