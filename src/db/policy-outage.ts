import { and, count, eq, sql } from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";

export type PolicyOutage = {
  repository: string;
  startedAt: number;
  error: string;
  policyPath: string;
  main: string;
  changedBy: string | null;
  questionId: string | null;
  questionItemId: string | null;
};

function columns(q: Q) {
  const outage = q.t.closeoutPolicyOutage;
  return {
    repository: outage.repository,
    startedAt: outage.startedAt,
    error: outage.error,
    policyPath: outage.policyPath,
    main: outage.mainSha,
    changedBy: outage.changedBySha,
    questionId: outage.questionId,
    questionItemId: outage.questionItemId,
  };
}

export function* getPolicyOutageSteps(q: Q, repository: string): Steps<PolicyOutage | null> {
  const outage = q.t.closeoutPolicyOutage;
  return (
    (yield* q.one(
      q.orm.select(columns(q)).from(outage).where(eq(outage.repository, repository)),
    )) ?? null
  );
}

export function* listPolicyOutagesSteps(q: Q): Steps<PolicyOutage[]> {
  return yield* q.all(q.orm.select(columns(q)).from(q.t.closeoutPolicyOutage));
}

export function* policyOutageAlertFactsSteps(q: Q) {
  const outage = q.t.closeoutPolicyOutage;
  const repo = q.t.workItemRepository;
  const item = q.t.workItem;
  return yield* q.all(
    q.orm
      .select({
        repository: outage.repository,
        since: outage.startedAt,
        error: outage.error,
        waiting: count(item.id),
      })
      .from(outage)
      .leftJoin(
        repo,
        eq(sql`lower(${repo.owner} || '/' || ${repo.repo})`, sql`lower(${outage.repository})`),
      )
      .leftJoin(
        item,
        and(eq(item.id, repo.itemId), eq(item.state, "queued"), eq(item.cancelRequested, 0)),
      )
      .groupBy(outage.repository, outage.startedAt, outage.error),
  );
}

export function* policyOutageBindingSteps(q: Q, repository: string) {
  const r = q.t.workItemRepository;
  return yield* q.one(
    q.orm
      .select({ owner: r.owner, repo: r.repo, remoteUrl: r.remoteUrl })
      .from(r)
      .where(eq(sql`${r.owner} || '/' || ${r.repo}`, repository))
      .limit(1),
  );
}

export async function getPolicyOutage(store: Db, repository: string): Promise<PolicyOutage | null> {
  return store.run((q) => getPolicyOutageSteps(q, repository));
}

type PolicyOutageInput = {
  repository: string;
  error: string;
  policyPath: string;
  main: string;
  changedBy: string | null;
  now: number;
};

export function* recordPolicyOutageSteps(q: Q, input: PolicyOutageInput): Steps<PolicyOutage> {
  const outage = q.t.closeoutPolicyOutage;
  const current = yield* getPolicyOutageSteps(q, input.repository);
  if (current && current.error === input.error && current.changedBy === input.changedBy) {
    yield* q.exec(
      q.orm
        .update(outage)
        .set({ mainSha: input.main })
        .where(eq(outage.repository, input.repository)),
    );
  } else {
    const row = {
      repository: input.repository,
      startedAt: input.now,
      error: input.error,
      policyPath: input.policyPath,
      mainSha: input.main,
      changedBySha: input.changedBy,
      questionId: null,
      questionItemId: null,
    };
    yield* q.exec(
      q.orm.insert(outage).values(row).onConflictDoUpdate({ target: outage.repository, set: row }),
    );
  }
  return (yield* getPolicyOutageSteps(q, input.repository))!;
}

export function* setPolicyOutageQuestionSteps(
  q: Q,
  repository: string,
  question: { id: string; itemId: string } | null,
) {
  const outage = q.t.closeoutPolicyOutage;
  yield* q.exec(
    q.orm
      .update(outage)
      .set({ questionId: question?.id ?? null, questionItemId: question?.itemId ?? null })
      .where(eq(outage.repository, repository)),
  );
}

export function* endPolicyOutageSteps(q: Q, repository: string): Steps<PolicyOutage | null> {
  const outage = q.t.closeoutPolicyOutage;
  const current = yield* getPolicyOutageSteps(q, repository);
  if (current) yield* q.exec(q.orm.delete(outage).where(eq(outage.repository, repository)));
  return current;
}
