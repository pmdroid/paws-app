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
  type StepStates,
  Work as WorkText,
  type WorkflowKit,
} from "../plugins";
import { Anything } from "./definition";
import { parseTime, validTimeZone } from "../core";
import { Refused } from "../executions";

export type Plan = z.output<typeof Proposal.schema>;
export type Did = Readonly<{ work: string } | { refused: string }>;

/* Why: The only parts that live in Paws itself, because each one waits for a person, starts work or keeps the result. */
export type Work = Readonly<{
  /* Invariant: One subject gives one piece of work. So Save and then Start give one, and so do two workflows. */
  save(by: string, subject: string, plan: Plan): Promise<Did>;
  start(by: string, subject: string, plan: Plan): Promise<Did>;
}>;
const Handed = contract("work-item@1", z.strictObject({ work: z.string() }));
const Nothing = contract("nothing@1", z.strictObject({}));
const full = ["title", "problem", "accept", "repository"];
const handed = (did: Did) => {
  if ("refused" in did) throw new Refused(did.refused);
  return { gives: did };
};

/* Why: These four follow the work of the issue and its executions, so nothing runs them here. */
const followed = async (): Promise<never> => {
  throw new Refused("Paws does this on the work of the issue.");
};

/* Why: Only Paws knows that a person still has to decide, so these are words for a stop that it saved itself. */
const DECIDING: StepStates = {
  asking: { means: "person", line: "Somebody has to decide", who: "team", act: "open-run" },
};

export const ownParts = (work: Work) =>
  ({
    triggers: {
      issue: trigger({
        title: "An issue is handed to Paws",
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
        run: async (_, { subject, takes: { proposal } }) =>
          handed(await work.save(proposal.by, subject, proposal.value)),
      }),
      "start-work": step([], {
        title: "Start the coding agent",
        takes: { proposal: one(approved(Proposal), { full }) },
        gives: Handed,
        run: async (_, { subject, takes: { proposal } }) =>
          handed(await work.start(proposal.by, subject, proposal.value)),
      }),
      implement: step([], {
        title: "Build it",
        takes: { plan: one(approved(WorkText)) },
        gives: Changed,
        run: followed,
      }),
      closeout: step([], {
        title: "Check and review it",
        takes: { change: one(Changed) },
        gives: Passed,
        run: followed,
      }),
      "pull-request": step([], {
        title: "Open the pull request",
        outside: true,
        takes: { passed: one(Passed) },
        gives: Pull,
        run: followed,
      }),
      merge: step([], {
        title: "Merge the commit that passed",
        outside: true,
        takes: { pull: one(Pull) },
        gives: Merged,
        run: followed,
      }),
      report: step([], {
        title: "Keep it as the result",
        takes: { message: one(Message) },
        gives: Message,
        run: async (_, { takes: { message } }) => ({ gives: message }),
      }),
    },
  }) satisfies WorkflowKit;
