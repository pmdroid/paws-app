import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import type { RestartReason } from "../core";
import { type Q, type Db, type Steps } from "./db";
import { jsonText } from "./json-text";
import type { linkAsk as linkAskTable } from "./schema-pg";

/** What a link ask wants a signed-in person to decide on the item page. */
export type LinkAskKind =
  | "bypass"
  | "screenshots"
  | "risk"
  | "question"
  | "rounds"
  | "rule"
  | "spend";

/**
 * `approve` bypasses, accepts or approves (on `rule`, the break of a rule set to
 * `onFail: approve`, with a reason); `changes` sends the item back with a note;
 * `answer` answers a question kind. `rethink`, `continue` and `stop` answer the
 * `rounds` kind once review attempts ran out; `stop` also stops a `risk` ask with its pull
 * request left open. A Linear reply is none of the first three; on a `rounds` ask it is
 * `rethink` with the reply as the note.
 */
export type LinkAskDecision =
  | "approve"
  | "changes"
  | "answer"
  | "rethink"
  | "continue"
  | "split"
  | "stop";

/** The decisions each kind takes on the item page. */
export const LINK_ASK_DECISIONS: Record<LinkAskKind, readonly LinkAskDecision[]> = {
  bypass: ["approve", "changes", "stop"],
  screenshots: ["approve", "changes"],
  risk: ["approve", "changes", "stop"],
  question: ["answer"],
  rounds: ["rethink", "continue", "split", "stop"],
  rule: ["approve", "changes"],
  spend: ["continue", "split", "stop"],
};

/** Decisions that need a note: what to change, or the answer. */
export const LINK_ASK_NOTE_REQUIRED: ReadonlySet<LinkAskDecision> = new Set(["changes", "answer"]);

/** One failed review round: the commit reviewed and how many findings it got. */
export type ReviewRound = { head: string; findings: number; lines?: number; files?: number };

/** A finding the last round still reported, with the class of bug its explanation starts with. */
export type OpenReviewFinding = {
  severity: string;
  location: string;
  bugClass: string;
  sentence?: string;
};

/** What a `rounds` ask shows: each round, the open findings, and the class that recurs most. */
export type LinkAskRounds = {
  rounds: ReviewRound[];
  open: OpenReviewFinding[];
  /** The bug class seen on two or more heads that an open finding has. Null otherwise. */
  bugClass: string | null;
  /** Rounds a Keep going grants: the policy's `maxFailedReviewAttempts`. Null when unknown. */
  limit: number | null;
  /** The findings as the fixer gets them, for the restart. */
  handoff: string;
  split?: number;
  /** Why the question recommends Split, shown to the person. Split leads the options when set. */
  recommendSplit?: string;
  early?: number;
  seen?: string[];
};

export type LinkAskSpend = {
  spentUsd: number;
  runs: number;
  budgetUsd: number;
  stepUsd: number;
  grantedUsd: number;
  diff?: { lines: number; files: number };
  split?: number;
  underBudget?: true;
  splitStartedAt?: number;
  turns?: { count: number; limit: number; step: number; granted: number };
  repositoryLimits?: { item_turns?: number; item_spend_usd?: number };
  held: {
    reason: RestartReason;
    handoff: string;
    payload: Record<string, unknown>;
    fixRecords?: string[];
  };
};

export type LinkAskClosed = "decided" | "guidance" | "head_moved" | "cancelled";

/** A question answered on the item page, bound to one head commit. Keyed by its question. */
export type LinkAsk = {
  questionId: string;
  itemId: string;
  kind: LinkAskKind;
  headCommit: string;
  link: string;
  title: string;
  detail: string;
  /** Linear user ids that may decide: the delegator and the project lead. */
  answerers: string[];
  createdAt: number;
  decision: LinkAskDecision | null;
  note: string | null;
  decidedBy: string | null;
  decidedAt: number | null;
  closedReason: LinkAskClosed | null;
  closedAt: number | null;
  /** Set on the `rounds` kind only. */
  rounds: LinkAskRounds | null;
  spend: LinkAskSpend | null;
  pendingLinearChoice: typeof linkAskTable.$inferSelect.pendingLinearChoice;
};

type LinkAskInput = Omit<
  LinkAsk,
  | "decision"
  | "note"
  | "decidedBy"
  | "decidedAt"
  | "closedReason"
  | "closedAt"
  | "rounds"
  | "spend"
  | "pendingLinearChoice"
> & { rounds?: LinkAskRounds; spend?: LinkAskSpend };

export function* insertLinkAskSteps(q: Q, input: LinkAskInput) {
  const { linkAsk } = q.t;
  yield* q.exec(
    q.orm.insert(linkAsk).values({
      questionId: input.questionId,
      itemId: input.itemId,
      kind: input.kind,
      headCommit: input.headCommit,
      link: input.link,
      title: input.title,
      detail: input.detail,
      answerers: input.answerers,
      createdAt: input.createdAt,
      rounds: input.rounds === undefined ? null : input.rounds,
      spend: input.spend ?? null,
    }),
  );
  return (yield* getLinkAskSteps(q, input.questionId))!;
}

export async function insertLinkAsk(store: Db, input: LinkAskInput): Promise<LinkAsk> {
  return store.run((q) => insertLinkAskSteps(q, input));
}

function selectLinkAsks(q: Q) {
  const { linkAsk } = q.t;
  return q.orm
    .select({
      ...getTableColumns(linkAsk),
      answerers: jsonText(linkAsk.answerers),
      rounds: sql<string | null>`${jsonText(linkAsk.rounds)}`,
      spend: sql<string | null>`${jsonText(linkAsk.spend)}`,
    })
    .from(linkAsk);
}

export function* getLinkAskSteps(q: Q, questionId: string) {
  const row = yield* q.one(selectLinkAsks(q).where(eq(q.t.linkAsk.questionId, questionId)));
  return row === undefined ? null : mapLinkAsk(row);
}

export function* getLinkAsksSteps(q: Q, questionIds: readonly string[]) {
  const rows =
    questionIds.length === 0
      ? []
      : yield* q.all(selectLinkAsks(q).where(inArray(q.t.linkAsk.questionId, [...questionIds])));
  return new Map(rows.map((row) => [row.questionId, mapLinkAsk(row)]));
}

export async function getLinkAsk(store: Db, questionId: string): Promise<LinkAsk | null> {
  return store.run((q) => getLinkAskSteps(q, questionId));
}

/** Link asks of the item that nobody decided and nothing closed, oldest first. */
export function* openLinkAsksSteps(q: Q, itemId: string) {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    selectLinkAsks(q)
      .where(and(eq(linkAsk.itemId, itemId), isNull(linkAsk.closedAt)))
      .orderBy(asc(linkAsk.createdAt), asc(linkAsk.questionId)),
  );
  return rows.map(mapLinkAsk);
}

export function* openSpendLinkAsksSteps(q: Q) {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    selectLinkAsks(q)
      .where(and(eq(linkAsk.kind, "spend"), isNull(linkAsk.closedAt)))
      .orderBy(asc(linkAsk.createdAt), asc(linkAsk.questionId)),
  );
  return rows.map(mapLinkAsk);
}

export async function openLinkAsks(store: Db, itemId: string): Promise<LinkAsk[]> {
  return store.run((q) => openLinkAsksSteps(q, itemId));
}

/** Every link ask of the item, oldest first. */
export function* listLinkAsksSteps(q: Q, itemId: string) {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    selectLinkAsks(q)
      .where(eq(linkAsk.itemId, itemId))
      .orderBy(asc(linkAsk.createdAt), asc(linkAsk.questionId)),
  );
  return rows.map(mapLinkAsk);
}

type LinkAskDecisionInput = {
  decision: LinkAskDecision;
  note: string | null;
  decidedBy: string;
  now: number;
};

/** Records who decided what. Returns false when the ask was already closed. */
export function* recordLinkAskDecisionSteps(q: Q, questionId: string, input: LinkAskDecisionInput) {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(linkAsk)
      .set({
        pendingLinearChoice: null,
        decision: input.decision,
        note: input.note,
        decidedBy: input.decidedBy,
        decidedAt: input.now,
        closedReason: "decided",
        closedAt: input.now,
      })
      .where(and(eq(linkAsk.questionId, questionId), isNull(linkAsk.closedAt)))
      .returning({ questionId: linkAsk.questionId }),
  );
  return rows.length > 0;
}

export function* setPendingLinearChoiceSteps(
  q: Q,
  questionId: string,
  previous: LinkAsk["pendingLinearChoice"],
  choice: LinkAsk["pendingLinearChoice"],
) {
  const { linkAsk } = q.t;
  const pending = linkAsk.pendingLinearChoice;
  const rows = yield* q.all(
    q.orm
      .update(linkAsk)
      .set({ pendingLinearChoice: choice })
      .where(
        and(
          eq(linkAsk.questionId, questionId),
          isNull(linkAsk.closedAt),
          previous === null ? isNull(pending) : eq(pending, previous),
        ),
      )
      .returning({ questionId: linkAsk.questionId }),
  );
  return rows.length > 0;
}

export async function recordLinkAskDecision(
  store: Db,
  questionId: string,
  input: LinkAskDecisionInput,
): Promise<boolean> {
  return store.run((q) => recordLinkAskDecisionSteps(q, questionId, input));
}

type LinkAskCloseInput = {
  reason: Exclude<LinkAskClosed, "decided">;
  note?: string;
  by?: string;
  now: number;
};

/** Closes the ask without a decision. A guidance reply keeps its text as the note. */
export function* closeLinkAskSteps(q: Q, questionId: string, input: LinkAskCloseInput) {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(linkAsk)
      .set({
        pendingLinearChoice: null,
        closedReason: input.reason,
        closedAt: input.now,
        note: sql`COALESCE(${input.note ?? null}, ${linkAsk.note})`,
        decidedBy: sql`COALESCE(${input.by ?? null}, ${linkAsk.decidedBy})`,
      })
      .where(and(eq(linkAsk.questionId, questionId), isNull(linkAsk.closedAt)))
      .returning({ questionId: linkAsk.questionId }),
  );
  return rows.length > 0;
}

export async function closeLinkAsk(
  store: Db,
  questionId: string,
  input: LinkAskCloseInput,
): Promise<boolean> {
  return store.run((q) => closeLinkAskSteps(q, questionId, input));
}

type LinkAskRow = Omit<typeof linkAskTable.$inferSelect, "answerers" | "rounds" | "spend"> & {
  answerers: string;
  rounds: string | null;
  spend: string | null;
};

function mapLinkAsk(row: LinkAskRow): LinkAsk {
  return {
    questionId: row.questionId,
    itemId: row.itemId,
    kind: row.kind as LinkAskKind,
    headCommit: row.headCommit,
    link: row.link,
    title: row.title,
    detail: row.detail,
    answerers: JSON.parse(row.answerers) as string[],
    createdAt: row.createdAt,
    decision: row.decision as LinkAskDecision | null,
    note: row.note,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
    closedReason: row.closedReason as LinkAskClosed | null,
    closedAt: row.closedAt,
    pendingLinearChoice: row.pendingLinearChoice,
    rounds: row.rounds === null ? null : (JSON.parse(row.rounds) as LinkAskRounds),
    spend: row.spend === null ? null : (JSON.parse(row.spend) as LinkAskSpend),
  };
}

export function* grantSpendSteps(q: Q, ask: LinkAsk): Steps<number> {
  const { turns, ...spend } = ask.spend!;
  const granted = spend.grantedUsd + (spend.underBudget ? 0 : spend.stepUsd);
  const raised = turns ? { turns: { ...turns, granted: turns.granted + turns.step } } : {};
  yield* q.exec(
    q.orm
      .update(q.t.linkAsk)
      .set({ spend: { ...spend, grantedUsd: granted, ...raised } })
      .where(eq(q.t.linkAsk.questionId, ask.questionId)),
  );
  return granted;
}

function splitUnused(q: Q, questionId: string) {
  const { linkAsk } = q.t;
  return and(
    eq(linkAsk.questionId, questionId),
    eq(linkAsk.decision, "split"),
    sql`${linkAsk.spend}->>'splitStartedAt' IS NULL`,
  );
}

export function* consumeSpendSplitSteps(q: Q, questionId: string, now: number): Steps<boolean> {
  const { linkAsk } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(linkAsk)
      .set({ spend: sql`${linkAsk.spend} || jsonb_build_object('splitStartedAt', ${now}::bigint)` })
      .where(splitUnused(q, questionId))
      .returning({ questionId: linkAsk.questionId }),
  );
  return rows.length > 0;
}

export function* spendSplitGrantedSteps(q: Q, questionId: string): Steps<boolean> {
  const { linkAsk } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: linkAsk.questionId }).from(linkAsk).where(splitUnused(q, questionId)),
  );
  return row !== undefined;
}
