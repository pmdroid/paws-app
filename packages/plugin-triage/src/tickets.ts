import { z } from "zod";
import { collection, type Paws, type Row } from "../../../src/plugins/api";
import type { Ticket } from "./message";

export const needs = ["data", "helper", "start"] as const;
export type Host = Paws<typeof needs>;

const choice = <const V extends string>(value: V, title: string) =>
  z.literal(value).meta({ title });

/* Invariant: These four are all that leaves Triage when somebody presses Go. */
export const plan = {
  title: z.string().min(1).max(200).meta({ title: "Title of the work" }),
  plan: z.string().min(1).max(8000).meta({ title: "Plan" }),
  accept: z.string().min(1).max(2000).meta({ title: "Done when" }),
  repository: z.string().min(1).max(300).meta({ title: "Repository", shows: "repository" }),
};

const TicketRow = z.strictObject({
  ticket: z.string().max(500).meta({ title: "Ticket" }),
  number: z.string().max(50).meta({ title: "Number" }).optional(),
  link: z.string().max(2000).meta({ title: "Open in Pylon", shows: "link" }).optional(),
  text: z.string().max(17_000).meta({ title: "Ticket text" }),
  arrived: z.number().meta({ title: "Arrived", shows: "time" }),
  status: z
    .union([
      choice("new", "New"),
      choice("ready", "Ready"),
      choice("unclear", "Unclear"),
      choice("started", "Started"),
      choice("dismissed", "Dismissed"),
    ])
    .meta({ title: "Status" }),
  open: z.boolean().meta({ title: "Waits for a decision" }),
  title: plan.title.optional(),
  plan: plan.plan.optional(),
  accept: plan.accept.optional(),
  repository: plan.repository.optional(),
  missing: z.string().max(1000).meta({ title: "What is missing" }).optional(),
  notes: z.string().max(4000).meta({ title: "Notes, which stay in Triage" }).optional(),
});
export type TicketRow = Row<z.output<typeof TicketRow>>;

export const tickets = collection({
  name: "tickets",
  version: 1,
  value: TicketRow,
  keepDays: 90,
});

const TRIES = 5;
const noPlan = {
  ...{ title: undefined, plan: undefined, accept: undefined, repository: undefined },
  ...{ missing: undefined, notes: undefined },
};
const isSame = ({ value }: TicketRow, { facts }: Ticket) =>
  value.ticket === facts.ticket &&
  value.number === facts.number &&
  value.link === facts.link &&
  value.text === facts.text;

/* Invariant: What a person decided stays, and the same ticket again changes nothing. A changed ticket loses its plan at once, so nobody starts from the old one. */
async function save({ data, now }: Host, ticket: Ticket): Promise<TicketRow> {
  const { id, facts } = ticket;
  for (let turn = 0; turn < TRIES; turn++) {
    const held = await data.get(tickets, id);
    if (held && (!held.value.open || isSame(held, ticket))) return held;
    const saved = held
      ? await data.change(tickets, id, held.revision, {
          ...{ number: undefined, link: undefined, ...facts },
          ...{ ...noPlan, status: "new" },
        })
      : await data.add(tickets, id, { ...facts, arrived: now(), status: "new", open: true });
    if (saved.kind === "saved" || saved.kind === "exists") return saved.row;
    if (saved.kind === "full" || saved.kind === "too_large" || saved.kind === "invalid")
      throw new Error(saved.reason);
  }
  throw new Error("The ticket kept changing.");
}

export async function receive(paws: Host, ticket: Ticket) {
  const { key, value } = await save(paws, ticket);
  // Why: Pylon sends a message again when Paws stopped in between, so a saved ticket without a plan asks once more.
  if (value.status === "new") await paws.helper.start({ key });
}
