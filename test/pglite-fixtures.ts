import { placeWorkSteps } from "./place-work";
import { workIn } from "./work-in";
import { TEST_AGENTS } from "./agent-facts";
import { afterAll, beforeAll, beforeEach, describe } from "bun:test";
import { and, asc, eq, is, sql } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import {
  FLOW_QUEUE,
  bindAgentAccount,
  bindWorkItemRepository,
  createAgentAccount,
  insertIssueVmSteps,
  holdTurnSteps,
  insertStartedRunSteps,
  listAgentBindings,
  listJobs,
  latestModelCatalogSteps,
  postgresDb,
  recordRunnerAccountCapability,
  saveAgentModelCatalog,
  pgSchema,
  type Db,
  type Job,
  type Q,
} from "../src/db";
import { RUNNER_MEMORY_ACCOUNT_PROTOCOL } from "../src/runner-protocol";
import { rows, tempStore } from "./pglite";
import { TEST_VMS } from "./vm-providers";

export type PgliteTestDb = { db: Db; close(): Promise<void> };

export function describePglite(suite: (open: () => Promise<PgliteTestDb>) => void): void {
  describe("pglite", () => suite(() => tempStore()));
}

const CREATE_EMPTY_TABLES = sql`CREATE FUNCTION empty_test_tables() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${sql.join(
  Object.values(pgSchema)
    .filter((value) => is(value, PgTable))
    .map((table) => sql`DELETE FROM ${sql.identifier(getTableConfig(table).name)};`),
  sql` `,
)} END $$`;

export function describeSharedPglite(suite: (db: () => Db) => void): void {
  describe("pglite", () => {
    let store: PgliteTestDb | undefined;
    beforeAll(async () => {
      store = await tempStore();
      await withoutForeignKeys(store.db);
      await rows(store.db, CREATE_EMPTY_TABLES);
    });
    afterAll(() => store?.close());
    beforeEach(() => rows(store!.db, sql`SELECT empty_test_tables()`));
    suite(() => store!.db);
  });
}

export function* insertWorkItemSteps(q: Q, id: string, now = 0) {
  yield* q.exec(
    q.orm.insert(q.t.workItem).values({
      id,
      delegationId: `delegation-${id}`,
      linearIssueId: `issue-${id}`,
      linearIdentifier: id,
      title: id,
      state: "queued",
      branchName: `paws/${id}`,
      position: 0,
      createdAt: now,
    }),
  );
  yield* insertStartedRunSteps(q, id, now);
  yield* holdTurnSteps(q, id, workIn("queued"), now);
}

/* Why: Says who started the item, the way the New work form does. */
export function* insertWorkStartSteps(
  q: Q,
  itemId: string,
  input: { workspaceId: string; userId: string },
) {
  yield* q.exec(
    q.orm.insert(q.t.workStart).values({
      itemId,
      workspaceId: input.workspaceId,
      idempotencyKey: `start:${itemId}`,
      mode: "code",
      proposedBy: input.userId,
      proposedAt: 0,
      startedBy: input.userId,
      startedAt: 0,
    }),
  );
}

export function insertWorkItem(db: Db, id: string, now = 0): Promise<void> {
  return db.run((q) => insertWorkItemSteps(q, id, now));
}

/* Why: Every change of started work also wakes its workflow, which most tests don't look at. */
export const workJobs = async (db: Db): Promise<Job[]> =>
  (await listJobs(db)).filter(({ queue }) => queue !== FLOW_QUEUE);

export async function withoutForeignKeys(db: Db): Promise<void> {
  await rows(db, sql`SET session_replication_role = replica`);
}

export function seed(db: Db, ...inserts: ((q: Q) => PromiseLike<unknown>)[]): Promise<void> {
  return db.run(function* (q) {
    for (const insert of inserts) yield* q.exec(insert(q));
  });
}

export function saveChangedPaths(
  db: Db,
  input: { itemId: string; head: string; paths: readonly string[]; recordedAt: number },
): Promise<void> {
  const changedPaths = [...new Set(input.paths)].sort();
  return db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.candidateRisk)
        .values({
          itemId: input.itemId,
          headSha: input.head,
          baseSha: "base",
          tier: "normal",
          paths: [],
          classifiedAt: input.recordedAt,
          recordedAt: input.recordedAt,
          changedPaths,
        })
        .onConflictDoUpdate({
          target: [q.t.candidateRisk.itemId, q.t.candidateRisk.headSha],
          set: { changedPaths, recordedAt: input.recordedAt },
        }),
    ),
  );
}

export function json(_db: Db, value: unknown): unknown {
  return value;
}

export function* insertRunnerBindingSteps(q: Q) {
  yield* q.exec(
    q.orm.insert(q.t.runner).values({
      id: "box",
      workspaceId: "acme",
      ownerUserId: "owner",
      name: "box",
      status: "active",
      createdAt: 0,
    }),
  );
  yield* q.exec(
    q.orm.insert(q.t.agentAccountBinding).values({
      id: "binding",
      workspaceId: "acme",
      accountId: "account",
      agent: "codex",
      runnerId: "box",
      quotaScope: "unknown",
      createdAt: 0,
    }),
  );
}

export function jsonValue(_q: Q, value: unknown): string {
  return value as string;
}

export function insertLinearSession(db: Db, sessionId: string, issueId: string | null = null) {
  return db.run(function* (q) {
    yield* q.exec(q.orm.insert(q.t.linearSession).values({ sessionId, issueId, createdAt: 0 }));
  });
}

export async function pullCommentOutcome(
  db: Db,
  source: string,
  commentId: number,
): Promise<string | null | undefined> {
  const row = await db.run(function* (q) {
    const { pullComment } = q.t;
    return yield* q.one(
      q.orm
        .select({ outcome: pullComment.outcome })
        .from(pullComment)
        .where(and(eq(pullComment.source, source), eq(pullComment.commentId, commentId))),
    );
  });
  return row?.outcome;
}

export function githubDeliveryRows(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.githubDelivery)
        .orderBy(asc(q.t.githubDelivery.receivedAt), asc(q.t.githubDelivery.deliveryId)),
    ),
  );
}

export function seedCredential(db: Db, accountId: string, agent: string, now = 0) {
  return seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.agentAccountCredential)
        .values({ accountId, agent, ciphertext: "", version: 1, updatedAt: now }),
    sealedCredentialSecret(accountId, now),
  );
}

export const sealedCredentialSecret =
  (accountId: string, now = 0, ciphertext = "sealed") =>
  (q: Q) =>
    q.orm
      .insert(q.t.secret)
      .values({ name: `agent-account-${accountId}`, ciphertext, updatedAt: now });

export const CURRENT_RUNNER_RELEASE = "0.1.149";

export function currentRunnerHost(q: Q, runnerId: string, reportedAt = 0) {
  return q.orm
    .insert(q.t.runnerHostStatus)
    .values({ runnerId, runnerVersion: CURRENT_RUNNER_RELEASE, reportedAt })
    .onConflictDoNothing();
}

export async function bindFixtureAccounts(db: Db, runnerId?: string, agent?: string) {
  const policies = await db.run((q) =>
    q.all(
      q.orm
        .select({
          workspaceId: q.t.runner.workspaceId,
          ownerUserId: q.t.runner.ownerUserId,
          runnerId: q.t.runner.id,
          agent: q.t.runnerAgentPolicy.agent,
          now: q.t.runner.createdAt,
        })
        .from(q.t.runner)
        .innerJoin(q.t.runnerAgentPolicy, eq(q.t.runner.id, q.t.runnerAgentPolicy.runnerId))
        .where(
          and(
            runnerId === undefined ? undefined : eq(q.t.runner.id, runnerId),
            agent === undefined ? undefined : eq(q.t.runnerAgentPolicy.agent, agent),
          ),
        ),
    ),
  );
  for (const row of policies) {
    await seed(db, (q) => currentRunnerHost(q, row.runnerId, row.now));
    const bindings = await listAgentBindings(db, row.workspaceId);
    if (
      !bindings.some(
        (b) => b.runnerId === row.runnerId && b.agent === row.agent && b.removedAt === null,
      )
    ) {
      const account = await createAgentAccount(db, {
        ownerUserId: row.ownerUserId,
        workspaceId: row.workspaceId,
        agent: row.agent,
        now: row.now,
      });
      await seedCredential(db, account.id, row.agent, row.now);
      await bindAgentAccount(db, {
        userId: row.ownerUserId,
        workspaceId: row.workspaceId,
        accountId: account.id,
        runnerId: row.runnerId,
        now: row.now,
      });
    }
    await reportFixtureBindings(db, row.workspaceId, row.runnerId, row.now);
  }
}

/* Why: Some tests share an issue VM's runner between items, which Paws never does. The runner gets the
 * sign-ins that its VM's row names, so each such runner needs a row that names every agent.
 */
export async function shareIssueVmRunners(db: Db) {
  await db.transaction(function* (q) {
    const { runner, issueVm } = q.t;
    const runners = yield* q.all(
      q.orm.select().from(runner).where(eq(runner.isolation, "issue_vm")),
    );
    for (const { id: runnerId, workspaceId, ownerUserId } of runners) {
      const own = q.orm.select().from(issueVm).where(eq(issueVm.runnerId, runnerId));
      if ((yield* q.all(own)).length) continue;
      const itemId = `vm-of-${runnerId}`;
      // Why: Tests take the first item as their own, so this one is the newest.
      yield* insertWorkItemSteps(q, itemId, 9_000_000_000_000);
      yield* placeWorkSteps(q, itemId, "cancelled");
      const id = yield* insertIssueVmSteps(q, {
        workspaceId,
        itemId,
        memberUserId: ownerUserId,
        provider: "host",
        spec: {
          vcpus: 1,
          memoryGb: 1,
          diskGb: null,
          packages: [],
          probeProfiles: ["claude", "codex", "opencode"].map((agent) => ({ agent, model: null })),
        },
        now: 0,
      });
      yield* q.exec(
        q.orm.update(issueVm).set({ runnerId, state: "deleted" }).where(eq(issueVm.id, id)),
      );
    }
  });
}

export async function reportFixtureBindings(
  db: Db,
  workspaceId: string,
  runnerId: string,
  now: number,
) {
  await recordRunnerAccountCapability(
    db,
    runnerId,
    {
      protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL,
      bindings: (await listAgentBindings(db, workspaceId))
        .filter((b) => b.runnerId === runnerId && b.removedAt === null)
        .map((b) => ({ bindingId: b.id, agent: b.agent })),
    },
    now,
  );
}

export async function signInFixtureRunner(db: Db, runnerId: string, agent: string) {
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent }).onConflictDoNothing(),
  );
  await bindFixtureAccounts(db, runnerId, agent);
}

export async function offerFixtureModels(
  db: Db,
  runnerId: string,
  agent: string,
  models: readonly string[],
  updatedAt = 0,
) {
  const [owner] = await db.run((q) =>
    q.all(
      q.orm
        .select({ userId: q.t.runner.ownerUserId })
        .from(q.t.runner)
        .where(eq(q.t.runner.id, runnerId)),
    ),
  );
  const current = await db.run((q) => latestModelCatalogSteps(q, runnerId, agent));
  const offered = current
    ? (JSON.parse(current) as { models: { id: string }[] }).models.map((entry) => entry.id)
    : [];
  await saveAgentModelCatalog(db, {
    runnerId,
    userId: owner!.userId,
    agent,
    model: "",
    resultJson: JSON.stringify({
      executionId: "01M5GCQ27RE0YMKT767K0P3451",
      commandId: `probe-${runnerId}`,
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      models: [...new Set([...offered, ...models])].map((id) => ({ id, name: id })),
    }),
    updatedAt,
  });
}

/* Why: Stores that the first tracker issue blocks the second. */
export function blockIssues(db: Db, ...edges: (readonly [blocker: string, blocked: string])[]) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workDependency).values(
      edges.map(([blockerRef, blockedRef]) => ({
        blockerKind: "linear",
        blockerRef,
        blockedKind: "linear",
        blockedRef,
      })),
    ),
  );
}

/* Why: Work whose repository isn't known yet is placed with any installed agent. */
export function withInstalledAgents(db: Db, ids = ["claude", "codex"]): Db {
  return postgresDb(db.orm, TEST_AGENTS, TEST_VMS, undefined, () =>
    ids.map((id) => ({ id, label: TEST_AGENTS().get(id)?.label ?? id, version: "1.0.0" })),
  );
}

/* Why: Paws takes the agents from a repository, so a run can't start without one. */
export async function bindFixtureRepository(db: Db, itemId: string): Promise<void> {
  await bindWorkItemRepository(db, itemId, {
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://github.com/acme/widgets.git",
  });
}
