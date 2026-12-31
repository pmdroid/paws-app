import { fixtureRepositoryConfig } from "./fixture-agents";
import { asc, eq } from "drizzle-orm";
import type { RepositoryBinding } from "../src/core";
import {
  listWorkItems,
  pgSchema,
  type Db,
  type SessionActivityKind,
  type WorkItemRecord,
} from "../src/db";
import { attachOrchestrator, type OrchestratorOptions } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { saveAndStartWork } from "../src/work-start";
import { withCloseoutRunner } from "./closeout-runner";
import { seed } from "./pglite-fixtures";

export const TEST_WORKSPACE = "ws";
export const TEST_STARTER = "starter";

/* Why: What the New work form would hold, with the key a tracker plugin gives an issue. */
export type TestIssue = {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  acceptanceCriteria?: string | null;
  /* Why: Null leaves the repository open, so Paws asks for it. Left out, it is the only repository there is. */
  repository?: string | null;
  blockedBy?: readonly string[];
};

export function testIssue(identifier: string, input: Partial<TestIssue> = {}): TestIssue {
  return { id: `issue-${identifier}`, identifier, title: "Add the export header", ...input };
}

export async function seedTestWorkspace(
  db: Db,
  repositories: readonly RepositoryBinding[] = [],
): Promise<void> {
  const now = Date.now();
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: TEST_WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: now })
        .onConflictDoNothing(),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({
          id: TEST_STARTER,
          linearUserId: null,
          githubId: 1,
          name: "Ada",
          email: "ada@example.invalid",
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values({
          workspaceId: TEST_WORKSPACE,
          userId: TEST_STARTER,
          role: "admin",
          source: "invite",
          active: 1,
          checkedAt: now,
        })
        .onConflictDoNothing(),
    ...repositories.map(
      (repository) => (q: Parameters<Parameters<typeof seed>[1]>[0]) =>
        q.orm
          .insert(q.t.repositoryCatalog)
          .values({
            repository: `${repository.owner}/${repository.repo}`,
            owner: repository.owner,
            repo: repository.repo,
            remoteUrl: repository.remoteUrl,
            defaultBranch: "main",
            refreshedAt: now,
          })
          .onConflictDoNothing(),
    ),
  );
}

/* Why: Starts work the way the New work form and an installed tracker plugin do. */
export async function startTestWork(
  db: Db,
  issue: TestIssue,
  repositories: readonly RepositoryBinding[] = [],
): Promise<WorkItemRecord> {
  await seedTestWorkspace(db, repositories);
  const only = repositories.length === 1 ? repositories[0]! : null;
  const started = await saveAndStartWork(db, {
    actor: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER },
    title: issue.title,
    brief: issue.description || issue.title,
    acceptanceCriteria: issue.acceptanceCriteria ?? null,
    repository:
      issue.repository === undefined ? only && `${only.owner}/${only.repo}` : issue.repository,
    source: { provider: "tracker", externalId: issue.id, key: issue.identifier },
    sourceInstance: "tracker",
    ...(issue.blockedBy
      ? {
          sourceBlockers: {
            issues: issue.blockedBy.map((externalId) => ({ externalId, hold: null })),
            readAt: Date.now(),
          },
        }
      : {}),
    idempotencyKey: `start:${issue.id}`,
  });
  if (!started.ok) throw new Error(started.refusal.message);
  return started.item;
}

/* Why: The work started from the test issue with this key, such as "ENG-7". */
export async function testWorkItem(db: Db, key: string): Promise<WorkItemRecord | undefined> {
  return (await listWorkItems(db)).find((item) => item.key === key);
}

/* Why: Answers the oldest open question the way the Paws session page does. */
export async function answerOpenQuestion(
  orchestrator: Pick<ReturnType<typeof attachOrchestrator>, "answerFromPaws">,
  db: Db,
  answer: string,
  sessionId?: string,
): Promise<"answered" | "rejected"> {
  const session =
    sessionId ??
    (
      await db.run((q) =>
        q.one(
          q.orm
            .select({ id: q.t.question.sessionId })
            .from(q.t.question)
            .where(eq(q.t.question.status, "open"))
            .orderBy(q.t.question.createdAt)
            .limit(1),
        ),
      )
    )?.id;
  const open = session === undefined ? null : await findOpenQuestion(db, session);
  if (!open) throw new Error("No open question");
  return orchestrator.answerFromPaws({
    questionId: open.id,
    answer,
    answeredBy: TEST_STARTER,
    answeredByName: "Ada",
  });
}

/* Why: What Paws posted on the session pages, oldest first. */
export function postedTexts(
  db: Db,
  kind?: SessionActivityKind,
): Promise<{ itemId: string | null; kind: string; body: string }[]> {
  return db.run((q) => {
    const { sessionActivity } = q.t;
    return q.all(
      q.orm
        .select({
          itemId: sessionActivity.itemId,
          kind: sessionActivity.kind,
          body: sessionActivity.body,
        })
        .from(sessionActivity)
        .where(kind && eq(sessionActivity.kind, kind))
        .orderBy(asc(sessionActivity.id)),
    );
  });
}

/* Why: Every question Paws asked, answered or not, oldest first. */
export function askedQuestions(db: Db): Promise<(typeof pgSchema.question.$inferSelect)[]> {
  return db.run((q) =>
    q.all(q.orm.select().from(q.t.question).orderBy(asc(q.t.question.createdAt))),
  );
}

export type TestWorkOrchestrator = ReturnType<typeof attachOrchestrator> & {
  /* Why: Starts one of `issues`: the one with this id or identifier, or the only one. */
  startIssue(issue?: string): Promise<WorkItemRecord>;
  /* Why: Answers the oldest open question, or the one of this session. */
  answerQuestion(answer: string, sessionId?: string): Promise<"answered" | "rejected">;
};

export function attachTestWork(
  options: Omit<OrchestratorOptions, "readRepositoryConfig"> &
    Partial<Pick<OrchestratorOptions, "readRepositoryConfig">> & { issues?: readonly TestIssue[] },
): TestWorkOrchestrator {
  const { issues = [], ...attached } = options;
  const orchestrator = attachOrchestrator({
    intakeHelper: async () => null,
    readRepositoryConfig: fixtureRepositoryConfig,
    ...withCloseoutRunner(attached),
  });
  return Object.assign(orchestrator, {
    async startIssue(id?: string) {
      const issue =
        id === undefined
          ? issues.length === 1
            ? issues[0]
            : undefined
          : issues.find((entry) => entry.id === id || entry.identifier === id);
      if (!issue) throw new Error(`No test issue ${id ?? "given"}`);
      const item = await startTestWork(options.store, issue, options.repositories ?? []);
      await orchestrator.reconcileExecution();
      return item;
    },
    answerQuestion: (answer: string, sessionId?: string) =>
      answerOpenQuestion(orchestrator, options.store, answer, sessionId),
  });
}
