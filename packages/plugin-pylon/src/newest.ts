import { createHash } from "node:crypto";
import { z } from "zod";
import { collection, type Paws } from "../../../src/plugins/api";
import type { Ticket } from "./message";

export const needs = ["data", "workflows"] as const;
export type Host = Paws<typeof needs>;

const Newest = z.strictObject({
  sentAt: z.number(),
  source: z.string().max(100),
  title: z.string().max(500),
  text: z.string().max(17_000),
  number: z.string().max(50).optional(),
  link: z.string().max(2000).optional(),
});
type Newest = z.output<typeof Newest>;

/* Why: A signature counts for five minutes, so only deliveries of the same few minutes can overtake each other. */
export const newest = collection({ name: "newest", version: 1, value: Newest, keepDays: 1 });

const TRIES = 5;

/* Why: A row's key takes 200 characters, and a ticket's ID alone can have that many. */
const keyOf = ({ route, id }: Ticket) =>
  createHash("sha256")
    .update(JSON.stringify([route, id]))
    .digest("hex");

/* Invariant: Gives the newest message about this ticket, which is this one or one that Pylon signed later. */
async function save({ data }: Host, key: string, value: Newest) {
  for (let turn = 0; turn < TRIES; turn++) {
    const held = await data.get(newest, key);
    if (held && held.value.sentAt > value.sentAt) return held;
    const saved = held
      ? await data.change(newest, key, held.revision, value)
      : await data.add(newest, key, value);
    if (saved.kind === "saved") return saved.row;
    if (saved.kind === "full" || saved.kind === "too_large" || saved.kind === "invalid")
      throw new Error(saved.reason);
  }
  throw new Error("The ticket kept changing.");
}

/* Invariant: Whatever order the messages came in, the newest one is the last that starts. So a late one starts nothing new, and it repairs a start that broke off. */
export async function startNewest(paws: Host, ticket: Ticket, sentAt: number) {
  const { route, id, report } = ticket;
  const key = keyOf(ticket);
  let row = await save(paws, key, { sentAt, ...report });
  for (let turn = 0; turn < TRIES; turn++) {
    const { sentAt: _, ...gives } = row.value;
    /* Invariant: Paws has one address and one signing key for a workspace and keeps workspaces apart, so the ID names the ticket. */
    const event = { key: id, about: { route }, gives };
    const runs = await paws.workflows.start("ticket", event);
    // Why: Another control plane can save a newer message between the save and the start.
    const now = await paws.data.get(newest, key);
    if (!now || now.revision === row.revision) return runs;
    row = now;
  }
  throw new Error("The ticket kept changing.");
}
