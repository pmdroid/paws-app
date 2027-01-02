import { and, asc, count, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { PolicyOutageReason } from "../core";
import { repositoryIdSql } from "./repository-id";
import { type Q, type Steps, type Db } from "./db";

export type PolicyOutage = {
  repository: string;
  startedAt: number;
  error: string;
  reason: PolicyOutageReason;
  policyPath: string;
  path: string;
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
    reason: outage.reason,
    policyPath: outage.policyPath,
    path: outage.path,
    main: outage.mainSha,
    changedBy: outage.changedBySha,
    questionId: outage.questionId,
    questionItemId: outage.questionItemId,
  };
}

export function* getPolicyOutageSteps(
  q: Q,
  repository: string,
  lock = false,
): Steps<PolicyOutage | null> {
  const outage = q.t.closeoutPolicyOutage;
  const query = q.orm.select(columns(q)).from(outage).where(eq(outage.repository, repository));
  return (yield* q.one(lock ? query.for("update") : query)) ?? null;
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
        reason: outage.reason,
        path: outage.path,
        waiting: count(item.id),
      })
      .from(outage)
      .leftJoin(repo, eq(sql`lower(${repositoryIdSql(repo)})`, sql`lower(${outage.repository})`))
      .leftJoin(
        item,
        and(eq(item.id, repo.itemId), eq(item.state, "queued"), eq(item.cancelRequested, 0)),
      )
      .groupBy(outage.repository, outage.startedAt, outage.error, outage.reason, outage.path),
  );
}

export function* policyOutageBindingSteps(q: Q, repository: string) {
  const r = q.t.workItemRepository;
  return yield* q.one(
    q.orm
      .select({ owner: r.owner, repo: r.repo, remoteUrl: r.remoteUrl })
      .from(r)
      .where(eq(repositoryIdSql(r), repository))
      .limit(1),
  );
}

export async function getPolicyOutage(store: Db, repository: string): Promise<PolicyOutage | null> {
  return store.run((q) => getPolicyOutageSteps(q, repository));
}

type PolicyOutageInput = {
  repository: string;
  error: string;
  reason: PolicyOutageReason;
  policyPath: string;
  path?: string;
  main: string;
  changedBy: string | null;
  now: number;
};

export function* recordPolicyOutageSteps(q: Q, input: PolicyOutageInput): Steps<PolicyOutage> {
  const outage = q.t.closeoutPolicyOutage;
  const path = input.path ?? ".agents/closeout.yaml";
  const current = yield* getPolicyOutageSteps(q, input.repository, true);
  const row = {
    repository: input.repository,
    startedAt: input.now,
    error: input.error,
    reason: input.reason,
    policyPath: input.policyPath,
    path,
    mainSha: input.main,
    changedBySha: input.changedBy,
    questionId: null,
    questionItemId: null,
  };
  if (!current) {
    yield* q.exec(q.orm.insert(outage).values(row).onConflictDoNothing());
  } else if (current.path === path && path === ".agents/closeout.yaml") {
    const changes =
      current.reason === input.reason &&
      current.error === input.error &&
      current.changedBy === input.changedBy
        ? { mainSha: input.main }
        : row;
    yield* q.exec(q.orm.update(outage).set(changes).where(eq(outage.repository, input.repository)));
  } else if (
    current.path === path &&
    current.reason !== input.reason &&
    current.questionId === null
  ) {
    yield* q.exec(q.orm.update(outage).set(row).where(eq(outage.repository, input.repository)));
  }
  return (yield* getPolicyOutageSteps(q, input.repository, true))!;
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

export function* queuedRepositoryItemIdsSteps(q: Q, repository: string): Steps<string[]> {
  const { workItem: item, workItemRepository: repo } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: item.id })
      .from(item)
      .innerJoin(repo, eq(repo.itemId, item.id))
      .where(
        and(
          eq(item.state, "queued"),
          eq(item.cancelRequested, 0),
          eq(sql`lower(${repositoryIdSql(repo)})`, repository.toLowerCase()),
        ),
      )
      .orderBy(asc(item.id)),
  );
  return rows.map(({ id }) => id);
}

const POLICY_OUTAGE = "policy_outage";

// Why: An item can ask before it is bound to a repository, so the question itself names it.
export function policyOutageReason(repository: string): string {
  return `${POLICY_OUTAGE}:${repository.toLowerCase()}`;
}

export function* lockPolicyOutageQuestionsSteps(
  q: Q,
  repository: string,
  questionId: string | null,
): Steps<{ id: string; body: string }[]> {
  const { question, workItemRepository: repo } = q.t;
  const bound = q.orm
    .select({ id: repo.itemId })
    .from(repo)
    .where(eq(sql`lower(${repositoryIdSql(repo)})`, repository.toLowerCase()));
  // Why: Questions of an older Paws name no repository, so only the repository of their item tells.
  return yield* q.all(
    q.orm
      .select({ id: question.id, body: question.body })
      .from(question)
      .where(
        and(
          eq(question.kind, "policy-outage"),
          inArray(question.status, ["open", "queued"]),
          isNull(question.cancelledAt),
          or(
            eq(question.reason, policyOutageReason(repository)),
            and(eq(question.reason, POLICY_OUTAGE), inArray(question.itemId, bound)),
            questionId === null ? undefined : eq(question.id, questionId),
          ),
        ),
      )
      .orderBy(asc(question.id))
      .for("update"),
  );
}

export function* endPolicyOutageSteps(
  q: Q,
  repository: string,
  path = ".agents/closeout.yaml",
): Steps<PolicyOutage | null> {
  const outage = q.t.closeoutPolicyOutage;
  return (
    (yield* q.one(
      q.orm
        .delete(outage)
        .where(and(eq(outage.repository, repository), eq(outage.path, path)))
        .returning(columns(q)),
    )) ?? null
  );
}
