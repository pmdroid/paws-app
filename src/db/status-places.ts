import { createHash } from "node:crypto";
import { and, asc, eq, exists, gt, inArray, isNull, max, notInArray, or, sql } from "drizzle-orm";
import type { SessionPlanStep } from "../core";
import type { Q, Steps } from "./db";
import { itemStateSinceSql } from "./item-state-since";
import type { statusSent } from "./schema-pg";

const DAY_MS = 24 * 60 * 60_000;
/* Invariant: A status in which only a number changed waits this long after the last one. */
const NUMBER_MS = 2 * 60_000;
/* Invariant: The last status goes out once more this long after the first time, when an older one can still arrive late. */
const AGAIN_MS = 60_000;
const ENDED = ["completed", "merged", "cancelled", "failed"] as const;

/* Invariant: A piece of work with the number that it had before its status was read. */
export type StatusMark = Readonly<{ itemId: string; changed: number }>;
export type SentStatus = typeof statusSent.$inferSelect;

export function* dueStatusMarksSteps(q: Q, limit: number): Steps<StatusMark[]> {
  const { statusChange: c } = q.t;
  return yield* q.all(
    q.orm
      .select({ itemId: c.itemId, changed: c.changed })
      .from(c)
      .where(gt(c.changed, c.looked))
      .orderBy(asc(c.itemId))
      .limit(limit),
  );
}

/* Invariant: Work that is open, or ended less than a day ago. Only its last status is still tried. */
function currentWork(q: Q, now: number) {
  const { workItem: i, workflowRun: r } = q.t;
  const since = now - DAY_MS;
  return or(
    notInArray(i.state, [...ENDED]),
    sql`coalesce(${itemStateSinceSql(q)}, ${i.createdAt}) > ${since}`,
    exists(
      q.orm
        .select({ one: sql`1` })
        .from(r)
        .where(and(eq(r.itemId, i.id), or(isNull(r.endedAt), gt(r.endedAt, since)))),
    ),
  );
}

export function* currentStatusMarksSteps(q: Q, now: number): Steps<StatusMark[]> {
  const { workItem: i, statusChange: c } = q.t;
  return yield* q.all(
    q.orm
      .select({ itemId: i.id, changed: sql<number>`coalesce(${c.changed}, 0)`.mapWith(Number) })
      .from(i)
      .leftJoin(c, eq(c.itemId, i.id))
      .where(currentWork(q, now))
      .orderBy(asc(i.id)),
  );
}

export function* isCurrentWorkSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const { workItem: i } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: i.id })
      .from(i)
      .where(and(eq(i.id, itemId), currentWork(q, now))),
  );
  return row !== undefined;
}

/* Invariant: Only up to the number from before the look, so a change during the look is looked at again. */
export function* statusLookedSteps(q: Q, marks: readonly StatusMark[]): Steps<void> {
  const { statusChange: c } = q.t;
  for (const { itemId, changed } of marks)
    yield* q.exec(
      q.orm
        .update(c)
        .set({ looked: changed })
        .where(and(eq(c.itemId, itemId), sql`${c.looked} < ${changed}`)),
    );
}

export function* sentStatusesSteps(q: Q, itemIds: readonly string[]): Steps<SentStatus[]> {
  const { statusSent: s } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(s)
      .where(inArray(s.itemId, [...itemIds])),
  );
}

export function* sentStatusSteps(
  q: Q,
  itemId: string,
  place: string,
): Steps<SentStatus | undefined> {
  return (yield* sentStatusesSteps(q, [itemId])).find((row) => row.place === place);
}

export function* saveSentStatusSteps(q: Q, row: SentStatus): Steps<void> {
  const { statusSent: s } = q.t;
  const { itemId: _item, place: _place, ...set } = row;
  yield* q.exec(
    q.orm
      .insert(s)
      .values(row)
      .onConflictDoUpdate({ target: [s.itemId, s.place], set }),
  );
}

/* Invariant: A number above every one that was sent, also when nothing raised it, as with a switch or a sign that is late. */
export function* statusNumberSteps(q: Q, itemId: string, place: string): Steps<number> {
  const { statusChange: c, statusSent: s } = q.t;
  const sent = yield* q.one(
    q.orm
      .select({ number: max(s.number) })
      .from(s)
      .where(and(eq(s.itemId, itemId), eq(s.place, place))),
  );
  const least = Number(sent?.number ?? 0) + 1;
  const row = yield* q.one(
    q.orm
      .insert(c)
      .values({ itemId, changed: least, looked: least })
      .onConflictDoUpdate({
        target: c.itemId,
        set: {
          changed: sql`greatest(${c.changed}, ${least})`,
          looked: sql`${c.looked} + greatest(${c.changed}, ${least}) - ${c.changed}`,
        },
      })
      .returning({ changed: c.changed }),
  );
  return row!.changed;
}

/* Invariant: What a place may know of one piece of work. `plan` is the list that the agent made for itself, and `issue` what the
 * place may know of the issue. Both belong to what the place has, so a change of one goes out. */
export type StatusAsk = Readonly<{
  shares: Readonly<{ workflowWords: boolean }>;
  plan?: readonly SessionPlanStep[];
  issue?: Readonly<{ key: string | null; title: string | null }>;
}>;
type Outside = Readonly<{
  means: string;
  step: string | null;
  outcome: string | null;
  who: string | null;
  steps: readonly Readonly<{ id: string; means: string }>[];
}>;
/* Security: The words that may leave Paws, by the piece of work. Work without a status isn't in the answer. */
export type OutsideStatuses<S extends Outside = Outside> = (
  q: Q,
  asks: ReadonlyMap<string, StatusAsk>,
  now: number,
) => Steps<Map<string, S>>;

/* Invariant: A place outside of Paws that shows the status of work. Paws tells each place by itself. */
export type StatusPlace = Readonly<{
  id: string;
  /* Invariant: Which of these pieces of work the place shows now. */
  asks(q: Q, itemIds: readonly string[]): Steps<ReadonlyMap<string, StatusAsk>>;
  /* Invariant: Adds the one waiting row of this work, without words, or lets it go out earlier. It never brings a send forward that
   * waits because the one before failed. */
  wait(q: Q, itemId: string, at: number, now: number): Steps<void>;
}>;

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url");
function sumsOf(status: Outside, { plan, issue }: StatusAsk) {
  const { means, step, outcome, who, steps } = status;
  return {
    checksum: digest([status, plan ?? null, issue ?? null]),
    urgent: digest([
      means,
      step,
      outcome,
      who,
      steps.map((one) => [one.id, one.means]),
      issue ?? null,
    ]),
  };
}

/* Invariant: When this status has to go out, or null when the place has it. */
function sendAt(
  sent: SentStatus | undefined,
  status: Outside,
  sums: ReturnType<typeof sumsOf>,
  now: number,
): number | null {
  if (sent?.sentAt == null) return now;
  const last = ["done", "failed", "cancelled"].includes(status.means);
  if (sent.checksum === sums.checksum) return sent.unclear && last ? sent.sentAt + AGAIN_MS : null;
  return sent.urgent === sums.urgent ? sent.sentAt + NUMBER_MS : now;
}

/* Invariant: Compares work with what each place got last. It sends nothing and only leaves a row for whoever does. */
export function* lookAtStatusesSteps(
  q: Q,
  itemIds: readonly string[],
  places: readonly StatusPlace[],
  statuses: OutsideStatuses,
  now: number,
): Steps<void> {
  if (itemIds.length === 0) return;
  const sent = new Map(
    (yield* sentStatusesSteps(q, itemIds)).map((row) => [`${row.place}\0${row.itemId}`, row]),
  );
  for (const place of places) {
    const asks = yield* place.asks(q, itemIds);
    if (asks.size === 0) continue;
    for (const [itemId, status] of yield* statuses(q, asks, now)) {
      const sums = sumsOf(status, asks.get(itemId)!);
      const at = sendAt(sent.get(`${place.id}\0${itemId}`), status, sums, now);
      if (at !== null) yield* place.wait(q, itemId, at, now);
    }
  }
}

export type NextStatus<S> = Readonly<{
  itemId: string;
  place: string;
  status: S;
  ask: StatusAsk;
  /* Invariant: Higher than that of every status that the place got before. */
  number: number;
}>;
type Before = Readonly<{ sent: SentStatus; sums: ReturnType<typeof sumsOf> }>;

/* Invariant: The newest status, made right before it goes out with the switches as they are now. Until the answer is known the send
 * counts as unclear and nothing counts as sent, so a server that stops in the middle leaves it so. Only whoever has the waiting row
 * may ask. */
export function* nextStatusSteps<S extends Outside>(
  q: Q,
  itemId: string,
  place: StatusPlace,
  statuses: OutsideStatuses<S>,
  now: number,
): Steps<{ next: NextStatus<S>; before: Before } | { next: null; at: number | null }> {
  const ask = (yield* place.asks(q, [itemId])).get(itemId);
  const status = ask && (yield* statuses(q, new Map([[itemId, ask]]), now)).get(itemId);
  if (!ask || !status) return { next: null, at: null };
  const found = yield* sentStatusSteps(q, itemId, place.id);
  const sums = sumsOf(status, ask);
  const at = sendAt(found, status, sums, now);
  if (at === null || at > now) return { next: null, at };
  const number = yield* statusNumberSteps(q, itemId, place.id);
  const sent: SentStatus = found ?? {
    ...{ itemId, place: place.id, number: 0, unclear: false },
    ...{ checksum: null, urgent: null, sentAt: null },
  };
  const unknown = { checksum: null, urgent: null, unclear: true } as const;
  yield* saveSentStatusSteps(q, { ...sent, number, ...unknown });
  return {
    next: { itemId, place: place.id, status, ask, number },
    before: { sent: { ...sent, number }, sums },
  };
}

/* Invariant: What came of the send: the place has it, it surely doesn't, or nobody knows. */
export function* statusAnswerSteps(
  q: Q,
  { sent, sums }: Before,
  answer: "sent" | "not_sent" | "unclear",
  now: number,
): Steps<void> {
  if (answer === "unclear") return;
  // Why: Another server took over and sent a newer one, so this answer came too late.
  const last = yield* sentStatusSteps(q, sent.itemId, sent.place);
  if (last?.number !== sent.number) return;
  if (answer === "not_sent") return yield* saveSentStatusSteps(q, sent);
  const again = sent.checksum === sums.checksum;
  yield* saveSentStatusSteps(q, {
    ...{ ...sent, ...sums },
    ...{ sentAt: now, unclear: sent.unclear && !again },
  });
}

/* Why: A place that starts to show the work again has nothing of it. */
export function* forgetSentStatusSteps(q: Q, itemId: string, place: string): Steps<void> {
  const { statusSent: s } = q.t;
  yield* q.exec(
    q.orm
      .update(s)
      .set({ checksum: null, urgent: null, sentAt: null })
      .where(and(eq(s.itemId, itemId), eq(s.place, place))),
  );
}
