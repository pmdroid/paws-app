import { eq, getTableColumns } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type LinkedPullCandidate = {
  number: number;
  title: string;
  headBranch: string;
  headSha: string;
};

export function* getLinkedPullSteps(q: Q, itemId: string) {
  const { workItemLinkedPull: linked, question } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ ...getTableColumns(linked), status: question.status, answer: question.answer })
      .from(linked)
      .leftJoin(question, eq(question.id, linked.questionId))
      .where(eq(linked.itemId, itemId)),
  );
  if (row === undefined) return null;
  const { status, answer, candidates, ...pull } = row;
  return {
    ...pull,
    candidates: candidates as readonly LinkedPullCandidate[] | null,
    waiting: status === "queued" || status === "open",
    answer: status === "answered" ? answer : null,
  };
}

export function* saveLinkedPullSteps(
  q: Q,
  itemId: string,
  linked: {
    pull?: LinkedPullCandidate & { owner: string; repo: string };
    question?: { id: string; candidates: readonly LinkedPullCandidate[] };
  },
): Steps<void> {
  const table = q.t.workItemLinkedPull;
  const { pull, question } = linked;
  const values = {
    owner: pull?.owner ?? null,
    repo: pull?.repo ?? null,
    number: pull?.number ?? null,
    headBranch: pull?.headBranch ?? null,
    headSha: pull?.headSha ?? null,
    candidates: question?.candidates ?? null,
  };
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ itemId, questionId: question?.id ?? null, ...values })
      .onConflictDoUpdate({ target: table.itemId, set: values }),
  );
}
