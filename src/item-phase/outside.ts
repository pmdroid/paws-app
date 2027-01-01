import {
  iso,
  PLAIN,
  resolve,
  withoutRun,
  type Means,
  type Outcome,
  type Said,
  type StatusFacts,
  type Who,
} from "./status";

/* Security: All that a place outside of Paws gets to know. Every field is written here by name, so a new field of the status
 * never leaves by itself. */
export type OutsideStatus = Readonly<{
  means: Means;
  code: string;
  line: string;
  outcome: Outcome | null;
  /* Security: A step has its place in the list as its id, since the workflow file chooses its name. */
  step: string | null;
  steps: readonly Readonly<{ id: string; title: string; means: Means }>[];
  /* Security: The kind of person who has to act, never a name. */
  who: Exclude<Who["kind"], "you"> | null;
  until: string | null;
}>;
/* Security: Only an admin allows words of workflow files. */
export type Shares = Readonly<{ workflowWords: boolean }>;

/* Security: The words of Paws and its plugins, and apart from them those of the workflow file. */
type Choice = Readonly<{ paws: string; file: string | null }>;
/* Invariant: What every place outside may get. What one of them does get is up to what an admin allowed it. */
export type LeavingStatus = Omit<OutsideStatus, "line" | "steps"> &
  Readonly<{
    line: Choice;
    steps: readonly Readonly<{ id: string; title: Choice; means: Means }>[];
  }>;

const lineOf = ({ means, outside, outsideFile = null }: Said & { means: Means }): Choice => ({
  paws: outside ?? PLAIN[means],
  file: outsideFile,
});

export function leavingStatusOf(facts: StatusFacts): LeavingStatus {
  const { steps, head, now: all, outcome } = resolve(facts);
  const { seesRun } = facts;
  const now = head && !seesRun ? withoutRun(all) : all;
  const kind = now.who?.kind ?? null;
  return {
    ...{ means: now.means, code: now.code, line: lineOf(now), outcome },
    step: seesRun && head ? String(steps.indexOf(head) + 1) : null,
    steps: (seesRun ? steps : []).map(({ step: { titles }, now: { means } }, index) => ({
      id: String(index + 1),
      title: { paws: titles?.outside ?? "Step", file: titles?.outsideFile ?? null },
      means,
    })),
    ...{ who: kind === "you" ? null : kind, until: iso(now.until) },
  };
}

export function outsideOf(status: LeavingStatus, shares: Shares): OutsideStatus {
  const { means, code, line, outcome, step, steps, who, until } = status;
  const pick = ({ paws, file }: Choice) => (shares.workflowWords && file !== null ? file : paws);
  return {
    ...{ means, code, line: pick(line), outcome, step },
    steps: steps.map(({ id, title, means: one }) => ({ id, title: pick(title), means: one })),
    ...{ who, until },
  };
}
