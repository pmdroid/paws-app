import { z } from "zod";
import {
  approved,
  contract,
  many,
  Evidence,
  Message,
  one,
  Period,
  Proposal,
  step,
  trigger,
  type WorkflowKit,
} from "../plugins";
import { Anything } from "./definition";
import { Refused } from "../executions";

/* Why: The only parts that live in Paws itself, because each one waits for a person, starts work or keeps the result. */
export type Work = Readonly<{
  /* Invariant: `saveWorkSteps` and `startWorkSteps` in src/work-start. The same key gives the same work. */
  save(by: string, key: string, plan: z.output<typeof Proposal.schema>): Promise<{ work: string }>;
  start(by: string, key: string, plan: z.output<typeof Proposal.schema>): Promise<{ work: string } | { refused: string }>;
}>;
const Handed = contract("work@1", z.strictObject({ work: z.string() }));
const Nothing = contract("nothing@1", z.strictObject({}));
const full = ["title", "problem", "accept", "repository"];
/* Why: One key for the ticket, not for the run. So Save and then Start give one piece of work, and so do two workflows. */
const workOf = (subject: string) => `workflow:${subject}`;

export const ownParts = (work: Work) =>
  ({
    triggers: {
      schedule: trigger({
        title: "On a schedule",
        gives: Period,
        settings: z.strictObject({
          every: z.enum(["day", "week"]).meta({ title: "Every" }),
          at: z.string().regex(/^\d\d:\d\d$/).default("08:00").meta({ title: "At" }),
          day: z
            .enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])
            .default("monday")
            .meta({ title: "Day of the week" }),
          zone: z.string().max(64).default("UTC").meta({ title: "Time zone" }),
        }),
      }),
    },
    steps: {
      decision: step([], {
        title: "Ask a person",
        takes: { show: one({ name: Anything, schema: z.unknown() }), notes: many(Evidence) },
        gives: Nothing,
        settings: z.strictObject({
          choices: z.record(z.string(), z.string().min(1).max(40)).meta({ title: "Buttons" }),
        }),
        choices: ({ choices }) => Object.keys(choices),
        run: async () => {
          throw new Refused("A person decides this.");
        },
      }),
      "save-work": step([], {
        title: "Save the work for later",
        takes: { proposal: one(approved(Proposal), { full }) },
        gives: Handed,
        run: async (_, { subject, takes: { proposal } }) => ({
          gives: await work.save(proposal.by, workOf(subject), proposal.value),
        }),
      }),
      "start-work": step([], {
        title: "Start the coding agent",
        takes: { proposal: one(approved(Proposal), { full }) },
        gives: Handed,
        run: async (_, { subject, takes: { proposal } }) => {
          const did = await work.start(proposal.by, workOf(subject), proposal.value);
          if ("refused" in did) throw new Refused(did.refused);
          return { gives: did };
        },
      }),
      report: step([], {
        title: "Keep it as the result",
        takes: { message: one(Message) },
        gives: Message,
        run: async (_, { takes: { message } }) => ({ gives: message }),
      }),
    },
  }) satisfies WorkflowKit;
