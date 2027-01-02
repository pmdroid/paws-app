import { z } from "zod";
import {
  approved,
  Changed,
  contract,
  many,
  Evidence,
  Merged,
  Message,
  one,
  Passed,
  Period,
  Proposal,
  Pull,
  step,
  trigger,
  type FactValues,
  type Says,
  type StepStates,
  Work as WorkText,
  wordsOf,
  type WorkflowKit,
} from "../plugins";
import { Anything } from "./definition";
import { parseTime, validTimeZone } from "../core";
import { Refused } from "../executions";
import { waitNotice, type StartWait } from "../work-start";

export type Plan = z.output<typeof Proposal.schema>;
export type Did = Readonly<
  /* Invariant: With `repository`, a person can choose another one or connect this one. */
  { work: string; waits?: StartWait } | { refused: string; repository?: string }
>;

/* Why: The only parts that live in Paws itself, because each one waits for a person, starts work or keeps the result. */
export type Work = Readonly<{
  /* Invariant: One subject gives one piece of work. So Save and then Start give one, and so do two workflows. */
  save(by: string, subject: string, plan: Plan): Promise<Did>;
  start(by: string, subject: string, plan: Plan): Promise<Did>;
}>;
const Handed = contract("work-item@1", z.strictObject({ work: z.string() }));
const Nothing = contract("nothing@1", z.strictObject({}));
const full = ["title", "problem", "accept", "repository"];
const NO_REPOSITORY = {
  means: "problem",
  line: "Paws can't work in {repository}",
  outside: "Paws can't work in the repository of this plan",
  detail: "{why}",
  facts: { repository: "name", why: "text" },
  who: "admin",
  act: "connections",
} as const;
const SAVES = {
  running: { means: "working", line: "The work is being saved" },
  saved: { means: "result", line: "The work is saved for later" },
  repository: NO_REPOSITORY,
} as const satisfies StepStates;
const STARTS = {
  running: { means: "working", line: "The work is being started" },
  started: { means: "result", line: "The work has started" },
  waits: {
    means: "result",
    line: "The work is saved and waits to start",
    detail: "{why}",
    facts: { why: "text" },
  },
  repository: NO_REPOSITORY,
} as const satisfies StepStates;
const handed = (paws: Says<{ repository: typeof NO_REPOSITORY }>, did: Did) => {
  if ("work" in did) return { gives: { work: did.work } };
  const { refused: why, repository } = did;
  throw repository ? paws.problem("repository", { repository, why }) : new Refused(why);
};

/* Why: These four follow the work of the issue and its executions, so nothing runs them here. */
const followed = async (): Promise<never> => {
  throw new Refused("Paws does this on the work of the issue.");
};

/* Why: Only Paws knows that a person still has to decide, so these are words for a stop that it saved itself. */
const DECIDING: StepStates = {
  asking: { means: "person", line: "Somebody has to decide", who: "team", act: "open-run" },
};

/* Invariant: What the four steps can say. They run on the work of the issue, so the status picks the state from saved rows. A
 * wait of Paws that isn't here, such as the queue or a usage limit, has the words of Paws.
 */
const BLOCK_STATES = {
  "paws/implement": {
    running: { means: "working", line: "The agent starts" },
    building: { means: "working", line: "{agent} builds it", facts: { agent: "public" } },
    tool: { means: "waiting", line: "{agent} waits for a tool", facts: { agent: "public" } },
    fixing: {
      means: "working",
      line: "{agent} fixes what {source} found, try {round} of {most}",
      facts: { agent: "public", source: "public", round: "count", most: "count" },
    },
    conflict: {
      means: "working",
      line: "{agent} resolves the conflict with other work",
      facts: { agent: "public" },
    },
    built: { means: "result", line: "The change is ready for its checks" },
  },
  "paws/closeout": {
    running: { means: "working", line: "The checks start" },
    checks: {
      means: "working",
      line: "{passed} of {all} checks passed",
      detail: "{check} runs. {note}",
      facts: { passed: "count", all: "count", check: "name", note: "text" },
    },
    held: {
      means: "waiting",
      line: "{check} fails for several issues, so it is tried again later",
      outside: "A check fails for several issues, so it is tried again later",
      facts: { check: "name" },
    },
    passed: {
      means: "result",
      line: "All {all} checks passed for {commit}",
      facts: { all: "count", commit: "public" },
    },
  },
  "paws/pull-request": {
    running: { means: "working", line: "The pull request is being opened" },
    updating: {
      means: "working",
      line: "#{number} gets the new commit",
      facts: { number: "count" },
    },
    open: { means: "result", line: "#{number} is open", facts: { number: "count" } },
  },
  "paws/merge": {
    running: { means: "working", line: "The merge is being prepared" },
    ci: {
      means: "waiting",
      line: "{passed} of {all} CI checks passed",
      facts: { passed: "count", all: "count" },
    },
    ci_wait: { means: "waiting", line: "Waiting for CI" },
    feedback: { means: "waiting", line: "The agent gets the feedback before the merge" },
    review: {
      means: "person",
      line: "Somebody has to approve #{number} in {host}",
      facts: { number: "count", host: "public" },
      who: "outside",
    },
    by_hand: {
      means: "person",
      line: "Somebody has to merge #{number} in {host}",
      facts: { number: "count", host: "public" },
      who: "outside",
    },
    lane: {
      means: "waiting",
      line: "{ahead} ahead in the merge lane",
      facts: { ahead: "count" },
    },
    host_lane: {
      means: "waiting",
      line: "Waiting in {host}'s merge queue",
      facts: { host: "public" },
    },
    leaving: {
      means: "waiting",
      line: "Waiting until {host} takes it out of its queue",
      facts: { host: "public" },
    },
    unread: {
      means: "waiting",
      line: "{host} does not show the reviews yet",
      facts: { host: "public" },
    },
    updating: { means: "waiting", line: "The branch is brought up to date" },
    limit: {
      means: "waiting",
      line: "{host} accepts no more calls for now",
      facts: { host: "public" },
    },
    confirming: {
      means: "waiting",
      line: "{host} has not confirmed the merge yet",
      facts: { host: "public" },
    },
    merging: {
      means: "working",
      line: "#{number} is being merged",
      facts: { number: "count" },
    },
  },
} satisfies Readonly<Record<string, StepStates>>;

type OwnState = Readonly<{ use: string; state: string; facts: FactValues }>;
/* Invariant: The words of one of these states, as the workflow file has them. Null when the step has no such state. */
export function ownWords(
  { use, state, facts }: OwnState,
  says: Readonly<Record<string, string>> = {},
) {
  const states = new Map<string, StepStates>(Object.entries(BLOCK_STATES)).get(use);
  const line = Object.hasOwn(says, state) ? says[state] : undefined;
  const came = states ? wordsOf(states, state, facts, { says: line }) : "";
  return typeof came === "string" ? null : { ...came.words, facts: came.facts };
}

export const ownParts = (work: Work) =>
  ({
    triggers: {
      issue: trigger({
        title: "An issue or other work is handed to Paws",
        gives: WorkText,
        settings: z.strictObject({
          label: z.string().min(1).max(100).optional().meta({ title: "Only with this label" }),
          from: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .meta({ title: "Only from this team or project" }),
        }),
      }),
      schedule: trigger({
        title: "On a schedule",
        gives: Period,
        settings: z.strictObject({
          every: z.enum(["day", "week"]).meta({ title: "Every" }),
          at: z
            .string()
            .refine((at) => at.length === 5 && parseTime(at), "Write a time such as 08:00.")
            .default("08:00")
            .meta({ title: "At" }),
          day: z
            .enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])
            .default("monday")
            .meta({ title: "Day of the week" }),
          zone: z
            .string()
            .max(64)
            .refine(validTimeZone, "Write a time zone such as Europe/Berlin.")
            .default("UTC")
            .meta({ title: "Time zone" }),
        }),
      }),
    },
    steps: {
      decision: {
        ...step([], {
          title: "Ask a person",
          takes: { show: one({ name: Anything, schema: z.unknown() }), notes: many(Evidence) },
          gives: Nothing,
          settings: z.strictObject({
            choices: z
              .record(z.string(), z.string().min(1).max(40))
              .refine((choices) => Object.keys(choices).length > 0, "Name at least one button.")
              .meta({ title: "Buttons" }),
          }),
          choices: ({ choices }) => Object.keys(choices),
          run: async () => {
            throw new Refused("A person decides this.");
          },
        }),
        states: DECIDING,
      },
      "save-work": step([], {
        title: "Save the work for later",
        takes: { proposal: one(approved(Proposal), { full }) },
        gives: Handed,
        states: SAVES,
        run: async (paws, { subject, takes: { proposal } }) => {
          const did = handed(paws, await work.save(proposal.by, subject, proposal.value));
          await paws.say("saved", {});
          return did;
        },
      }),
      "start-work": step([], {
        title: "Start the coding agent",
        takes: { proposal: one(approved(Proposal), { full }) },
        gives: Handed,
        states: STARTS,
        run: async (paws, { subject, takes: { proposal } }) => {
          const did = await work.start(proposal.by, subject, proposal.value);
          const given = handed(paws, did);
          if ("waits" in did && did.waits)
            await paws.say("waits", { why: waitNotice(did.waits).message });
          else await paws.say("started", {});
          return given;
        },
      }),
      implement: step([], {
        title: "Build it",
        takes: { plan: one(approved(WorkText)) },
        gives: Changed,
        states: BLOCK_STATES["paws/implement"],
        run: followed,
      }),
      closeout: step([], {
        title: "Check and review it",
        takes: { change: one(Changed) },
        gives: Passed,
        states: BLOCK_STATES["paws/closeout"],
        run: followed,
      }),
      "pull-request": step([], {
        title: "Open the pull request",
        outside: true,
        takes: { passed: one(Passed) },
        gives: Pull,
        states: BLOCK_STATES["paws/pull-request"],
        run: followed,
      }),
      merge: {
        ...step([], {
          title: "Merge the commit that passed",
          outside: true,
          takes: { pull: one(Pull) },
          gives: Merged,
          run: followed,
        }),
        states: BLOCK_STATES["paws/merge"],
      },
      report: step([], {
        title: "Keep it as the result",
        takes: { message: one(Message) },
        gives: Message,
        states: {
          running: { means: "working", line: "The result is being kept" },
          kept: { means: "result", line: "The result is kept" },
        },
        run: async (paws, { takes: { message } }) => {
          await paws.say("kept", {});
          return { gives: message };
        },
      }),
    },
  }) satisfies WorkflowKit;
