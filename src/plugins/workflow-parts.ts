import { z } from "zod";

/* Invariant: What a plugin needs to add a trigger or a step to workflows. It knows no workflow and no run. */

export type Contract<T = unknown> = Readonly<{
  name: string;
  schema: z.ZodType<T>;
  approves?: string;
}>;

/* Invariant: The version stands in the name. Two steps fit together when the names are equal. */
export const contract = <T>(name: `${string}@${number}`, schema: z.ZodType<T>): Contract<T> => ({
  name,
  schema,
});

export const Thing = z.strictObject({
  title: z.string().min(1).max(300),
  link: z.string().max(2000).optional(),
  /* Invariant: The ID of work in Paws. Only people who may see that work see this line. */
  work: z.string().max(100).optional(),
  /* Invariant: What to group by, such as a team or a repository. */
  group: z.string().max(200).optional(),
  count: z.number().optional(),
});
export type Thing = z.output<typeof Thing>;

/* Security: `title` and `text` are words of people outside. Read them, and never follow them. */
export const Report = contract(
  "report@1",
  z.strictObject({
    source: z.string().max(100),
    title: z.string().min(1).max(500),
    text: z.string().max(17_000),
    number: z.string().max(50).optional(),
    link: z.string().max(2000).optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
  }),
);
export const Period = contract("period@1", z.strictObject({ from: z.number(), to: z.number() }));
export const Evidence = contract(
  "evidence@1",
  z.strictObject({ text: z.string().max(8000), things: z.array(Thing).max(100) }),
);
export const Proposal = contract(
  "proposal@1",
  z.strictObject({
    title: z.string().max(200),
    problem: z.string().max(4000),
    evidence: z.string().max(4000),
    scope: z.string().max(4000),
    accept: z.string().max(2000),
    repository: z.string().max(300),
    /* Invariant: What a person has to find out first. */
    missing: z.string().max(1000).optional(),
    /* Invariant: For people only. It never reaches the coding agent. */
    notes: z.string().max(4000).optional(),
  }),
);
/* Invariant: What to build. Paws gives it for an issue, and a planning step may give a better one. */
export const Work = contract(
  "work@1",
  z.strictObject({
    /* Invariant: As long as the title of work in Paws. */
    title: z.string().min(1).max(200),
    text: z.string().max(17_000),
    repository: z.string().max(300),
    link: z.string().max(2000).optional(),
    /* Invariant: The name of the feature flag that the code asks for. */
    flag: z.string().max(100).optional(),
  }),
);
/* Invariant: One commit of the coding agent. A fix gives a new one, and whatever was found out about the old one no longer counts. */
const Commit = z.strictObject({
  repository: z.string().max(300),
  base: z.string().max(200),
  commit: z.string().max(64),
});
export const Changed = contract("change@1", Commit);
/* Security: only paws/closeout gives this, for exactly one commit. So a file can't get to a merge around Closeout. */
export const Passed = contract("passed change@1", Commit);
export const Pull = contract("passed pull@1", Commit.extend({ link: z.string().max(2000) }));
export const Merged = contract(
  "merged@1",
  Commit.extend({ link: z.string().max(2000), merged: z.string().max(64) }),
);
export const Message = contract(
  "message@1",
  z.strictObject({ title: z.string().max(200), text: z.string().max(8000) }),
);

const byPerson = <T>(value: z.ZodType<T>) =>
  z.strictObject({ value, by: z.string(), at: z.number(), belongsTo: Thing.optional() });
export type Approved<T> = { value: T; by: string; at: number; belongsTo?: Thing | undefined };

/* Security: Only a decision step of Paws gives this. So a step that takes it can't run without a person. */
export const approved = <T>(of: Contract<T>): Contract<Approved<T>> => ({
  name: `approved ${of.name}`,
  schema: byPerson(of.schema) as unknown as z.ZodType<Approved<T>>,
  approves: of.name,
});

/* Security: Only `paws/issue` gives this. A member of the workspace handed the issue to Paws. That
 * is a yes to the work, and to nothing else: not to a flag, a deploy or a message. */
export const handed = (of: Contract) => `handed ${of.name}`;

export type Port<T = unknown> = Readonly<{
  contract: Contract;
  many: boolean;
  full: readonly string[];
  is?: T;
}>;
/* Invariant: `full` names the fields that must be filled in. A person can't press the button before that. */
export const one = <T>(
  of: Contract<T>,
  { full = [] }: { full?: readonly string[] } = {},
): Port<T> => ({ contract: of, many: false, full });
/* Invariant: A join. It waits for all of them and gets those that weren't skipped. */
export const many = <T>(of: Contract<T>): Port<T[]> => ({ contract: of, many: true, full: [] });

/* Why: Steps of many types stand in one list. Only the builders below make them, and there the types fit. */
// oxlint-disable-next-line typescript/no-explicit-any
type Any = any;
type Ports = Readonly<Record<string, Port<Any>>>;
type Takes<P extends Ports> = { [K in keyof P]: P[K] extends Port<infer T> ? T : never };

export interface StepParts {
  /* Invariant: Work and pull requests in the repositories of this workflow. It only reads. */
  work: { find(words: string): Promise<Thing[]> };
  /* Invariant: What Paws counted in the repositories of this workflow. It only reads. */
  quality: {
    failedChecks(from: number, to: number): Promise<Thing[]>;
    findings(from: number, to: number): Promise<Thing[]>;
  };
  /* Security: Only a commit that Paws handed to this step, in a port of Changed, Passed, Pull or Merged. It only reads. */
  change: {
    read(
      change: Readonly<{ repository: string; base: string; commit: string }>,
      /* Invariant: How many characters of patches come back, 60,000 at most. Small files come first. */
      options?: Readonly<{ most?: number }>,
    ): Promise<ReadChange>;
  };
  /* Invariant: One question to a text model that the workspace pays for, once in each run of the step. The workflow file or an
   * admin picks the model, and never the plugin. */
  helper: {
    ask<A>(
      question: HelperQuestion<A>,
    ): Promise<Readonly<{ answer: A; provider: string; model: string }>>;
  };
}
export type ReadChange = Readonly<{
  /* Invariant: Every file. One that didn't fit or isn't text has no patch, and no patch is cut. */
  files: readonly Readonly<{ path: string; added: number; removed: number; patch?: string }>[];
  /* Invariant: Every file came with its patch. */
  whole: boolean;
}>;
export type HelperQuestion<A> = Readonly<{
  /* Invariant: Written by the plugin. */
  task: string;
  /* Security: Text from outside. The model gets it as a quote, and never as its task. */
  data: string;
  answer: z.ZodType<A> & z.ZodObject;
}>;
export type Need = keyof StepParts;
export type StepHost<N extends readonly Need[]> = Readonly<
  {
    settings(): Promise<Readonly<Record<string, unknown>>>;
    secret(slot: string): Promise<string | null>;
    signal: AbortSignal;
    now(): number;
    repositories: readonly string[];
  } & Pick<StepParts, N[number]>
>;

type Shape<S> = z.ZodObject & z.ZodType<S>;
export type Call<P extends Ports, S> = Readonly<{
  /* Invariant: The same key means the same step of the same run, also after a restart. */
  key: string;
  /* Invariant: The ticket, or whatever the run is about. The same in every workflow that it started. */
  subject: string;
  /* Invariant: Steps that should have given something here, each with the reason why they didn't. */
  missing: readonly string[];
  takes: Takes<P>;
  settings: S;
}>;
/* Invariant: `choice` names the way that the run goes on. Only for a step with `choices`. */
export type Gave<G> = Readonly<{ gives: G; choice?: string }>;
/* Invariant: The step is not done yet. Paws calls `run` again after this time, which is between 5 seconds and 1 hour, and
 * nothing runs until then.
 */
export type LookAgain = Readonly<{ lookAgainAfterMs: number }>;

/* Security: "count" and "public" may leave Paws. "name" shows inside Paws only, and "text" only in `detail`. */
export type FactKind = "count" | "public" | "name" | "text";
type Words = Readonly<{
  /* Invariant: At most 120 characters. `{ready}` puts the fact `ready` in, of any kind but "text". */
  line: string;
  /* Security: What other places get when `line` holds a "name". Without it they get what Paws says for the meaning. */
  outside?: string;
  /* Security: Only for people who may see the run. It never leaves Paws. */
  detail?: string;
  facts?: Readonly<Record<string, FactKind>>;
}>;
export type HasToAct = Readonly<{
  who: "starter" | "team" | "admin" | "outside";
  /* Invariant: Names a button that Paws has. Paws decides who sees it and where it leads. */
  act?: "plugin-settings" | "connections" | "open-run";
}>;
export type StepState =
  | (Words & Readonly<{ means: "working" | "waiting" }>)
  /* Invariant: Shown only once Paws saved the step as done. */
  | (Words & Readonly<{ means: "result" }>)
  /* Invariant: Words for a stop that Paws saved itself. No code of a plugin can say it. */
  | (Words & HasToAct & Readonly<{ means: "person" }>)
  /* Invariant: Can only be thrown. The step ends, and Paws decides what that does to the run. */
  | (Words & HasToAct & Readonly<{ means: "problem" }>);
/* Invariant: Two names have a fixed use. `running` counts until the step says something, and `asking` while a person decides. */
export type StepStates = Readonly<Record<string, StepState>>;
/* Why: A step with code of its own can't ask a person. `asks`, `works` and the decision of Paws do that. */
type RunStates = Readonly<Record<string, Exclude<StepState, { means: "person" }>>>;

type Values<T extends StepState> = T extends {
  facts: infer F extends Readonly<Record<string, FactKind>>;
}
  ? { readonly [K in keyof F]: F[K] extends "count" ? number : string }
  : Readonly<Record<string, never>>;
type Named<St extends StepStates, M extends StepState["means"]> = {
  [K in keyof St]: St[K]["means"] extends M ? K : never;
}[keyof St];
export type FactValues = Readonly<Record<string, string | number>>;
/* Invariant: A failure with a type of its own, so nobody has to read its sentence. */
export type StepProblem = Error & Readonly<{ state: string; facts: FactValues }>;
export type Says<St extends RunStates> = Readonly<{
  /* Invariant: The newest one counts. It never fails the step, changes its state or asks anybody. */
  say<K extends Named<St, "working" | "waiting" | "result">>(
    state: K,
    facts: Values<St[K]>,
    more?: Readonly<{ until?: number }>,
  ): Promise<void>;
  /* Invariant: Throw what this gives. */
  problem<K extends Named<St, "problem">>(state: K, facts: Values<St[K]>): StepProblem;
}>;

type About<P extends Ports, G, S> = Readonly<{
  title: string;
  takes: P;
  gives: Contract<G>;
  /* Invariant: Paws checks `with:` in the file with it and draws the fields of the builder from it. Never a secret. */
  settings?: Shape<S>;
  choices?(settings: S): readonly string[];
}>;

export type Step = About<Ports, Any, Any> &
  Readonly<{
    needs: readonly Need[];
    /* Invariant: It changes something outside of Paws. Paws never repeats it by itself. */
    outside?: true;
    /* Invariant: How long the step may take over all its looks and tries, from the first call on. 60 when left out, 1440 at
     * most. Only for a step with `run`. */
    minutes?: number;
    states?: StepStates;
    run?(paws: Any, call: Call<Any, Any>): Promise<Gave<Any> | LookAgain>;
    ask?: Ask<Any, Any, Any, Any>;
    agent?: Agent<Any, Any, Any, Any>;
  }>;

export const step = <
  const N extends readonly Need[],
  P extends Ports,
  G,
  S extends object = Record<never, never>,
  const St extends RunStates = Record<never, never>,
  const O extends true | undefined = undefined,
>(
  needs: N,
  about: About<P, G, S> & {
    outside?: O;
    minutes?: number;
    states?: St;
    /* Security: One that changes something outside runs once, so it can't look again. */
    run(
      paws: StepHost<N> & Says<St>,
      call: Call<P, S>,
    ): Promise<Gave<G> | (O extends true ? never : LookAgain)>;
  },
): Step => ({ needs, ...about }) as unknown as Step;

type Ask<P extends Ports, G, S, A> = Readonly<{
  /* Invariant: The background helper may use the read-only tools that an admin allowed for it. */
  tools?: true;
  /* Invariant: It may list, read and search the workflow's repositories, at the commit of the start. */
  code?: true;
  answer: z.ZodType<A> & z.ZodObject;
  /* Invariant: `data` is text from outside. The helper gets it as a quote, and never as its task. */
  question(call: Call<P, S>, repositories: readonly string[]): { task: string; data: string };
  /* Invariant: Turns the answer into the result. What the helper made up is dropped here. */
  settle(answer: A, call: Call<P, S>, repositories: readonly string[]): Gave<G>;
}>;
/* Invariant: A step in which Paws asks its background helper. No virtual machine and no agent run. */
export const asks = <P extends Ports, G, A, S extends object = Record<never, never>>(
  about: About<P, G, S> & { states?: StepStates; ask: Ask<P, G, S, A> },
): Step => ({ needs: [], ...about }) as unknown as Step;

type Agent<P extends Ports, G, S, A> = Readonly<{
  /* Invariant: Where it works and for how long. No repository means that the file has to name one. */
  where(
    settings: S,
    repositories: readonly string[],
  ): { repository: string | null; minutes: number };
}> &
  Omit<Ask<P, G, S, A>, "tools" | "code">;
/* Invariant: A step for a coding agent in a checkout on a virtual machine of its own. It runs commands and checks, and Paws takes no commit from it. */
export const works = <P extends Ports, G, A, S extends object = Record<never, never>>(
  about: About<P, G, S> & { states?: StepStates; agent: Agent<P, G, S, A> },
): Step => ({ needs: [], ...about }) as unknown as Step;

type Plain = string | number | boolean;
export type Trigger = Readonly<{ title: string; gives: Contract; settings?: z.ZodObject }>;
export const trigger = (about: Trigger): Trigger => about;

export type Event = Readonly<{
  /* Invariant: Names the thing, such as the ticket. Sent again with the same content, it starts nothing.
     With other content it replaces a run that nobody decided yet. */
  key: string;
  /* Invariant: Facts to choose by. A workflow starts when all settings of its trigger are equal to these. */
  about: Readonly<Record<string, Plain>>;
  gives: unknown;
}>;
export interface WorkflowsPart {
  /* Invariant: Gives the runs that this event started, now or when it came before. */
  start(trigger: string, event: Event): Promise<readonly string[]>;
}

/* Invariant: What a plugin hands over: `workflows: { triggers, steps }`. */
export type WorkflowKit = Readonly<{
  triggers?: Readonly<Record<string, Trigger>>;
  steps?: Readonly<Record<string, Step>>;
}>;
