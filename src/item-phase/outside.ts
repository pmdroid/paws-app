import { PLAIN, type Means, type Outcome, type Status, type Who } from "./status";

/* Security: All that a place outside of Paws gets to know. Every field is written here by name, so a new field of the status
 * never leaves by itself. */
export type OutsideStatus = Readonly<{
  means: Means;
  code: string;
  line: string;
  outcome: Outcome | null;
  step: string | null;
  steps: readonly Readonly<{ id: string; title: string; means: Means }>[];
  /* Security: The kind of person who has to act, never a name. */
  who: Who["kind"] | null;
  until: string | null;
}>;
/* Security: Only an admin allows words of workflow files. */
export type Shares = Readonly<{ workflowWords: boolean }>;

export function outsideOf(status: Status, _shares: Shares): OutsideStatus {
  const { means, code, outcome, step, steps, who, until } = status;
  return {
    ...{ means, code, line: PLAIN[means], outcome, step: step?.id ?? null },
    steps: steps.map(({ id, title, means: meansOfStep }) => ({ id, title, means: meansOfStep })),
    ...{ who: who?.kind ?? null, until },
  };
}
