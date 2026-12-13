import { and, count, eq, gte, sql, sum } from "drizzle-orm";
import type { Q } from "./db";
import type {
  slackModelSetting as slackModelSettingTable,
  slackModelUsage as slackModelUsageTable,
} from "./schema-pg";

export type SlackModelSettingRow = typeof slackModelSettingTable.$inferSelect;
export type SlackModelUsageRow = typeof slackModelUsageTable.$inferSelect;
export type NewSlackModelUsageRow = typeof slackModelUsageTable.$inferInsert;
export type SlackModelUsageFinish = Pick<
  SlackModelUsageRow,
  | "status"
  | "failure"
  | "responseModel"
  | "steps"
  | "toolCalls"
  | "inputTokens"
  | "outputTokens"
  | "cachedInputTokens"
  | "reasoningTokens"
  | "totalTokens"
  | "finishedAt"
  | "latencyMs"
>;
export type NewSlackModelSettingRow = typeof slackModelSettingTable.$inferInsert;
export type SlackModelSettingChange = Partial<
  Omit<SlackModelSettingRow, "workspaceId" | "revision" | "updatedAt">
>;

export function* slackModelSettingSteps(q: Q, workspaceId: string) {
  const { slackModelSetting } = q.t;
  const row = yield* q.one(
    q.orm.select().from(slackModelSetting).where(eq(slackModelSetting.workspaceId, workspaceId)),
  );
  return row ?? null;
}

export function* insertSlackModelSettingSteps(q: Q, row: NewSlackModelSettingRow) {
  const { slackModelSetting } = q.t;
  yield* q.exec(q.orm.insert(slackModelSetting).values(row).onConflictDoNothing());
}

export function* changeSlackModelSettingSteps(
  q: Q,
  workspaceId: string,
  expectedRevision: number,
  change: SlackModelSettingChange,
  now: number,
  bump = true,
) {
  const { slackModelSetting } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(slackModelSetting)
      .set({
        ...change,
        updatedAt: now,
        ...(bump ? { revision: sql`${slackModelSetting.revision} + 1` } : {}),
      })
      .where(
        and(
          eq(slackModelSetting.workspaceId, workspaceId),
          eq(slackModelSetting.revision, expectedRevision),
        ),
      )
      .returning({ revision: slackModelSetting.revision }),
  );
  return rows[0]?.revision ?? null;
}

export function* slackModelKeySteps(q: Q, workspaceId: string, options: { lock?: boolean } = {}) {
  const { slackModelKey } = q.t;
  const select = q.orm
    .select()
    .from(slackModelKey)
    .where(eq(slackModelKey.workspaceId, workspaceId));
  const row = yield* q.one(options.lock ? select.for("update") : select);
  return row ?? null;
}

export function* putSlackModelKeySteps(
  q: Q,
  input: {
    workspaceId: string;
    provider: string;
    revision: number;
    ciphertext: string;
    now: number;
  },
) {
  const { slackModelKey } = q.t;
  const set = {
    provider: input.provider,
    revision: input.revision,
    ciphertext: input.ciphertext,
    updatedAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(slackModelKey)
      .values({ workspaceId: input.workspaceId, ...set })
      .onConflictDoUpdate({ target: slackModelKey.workspaceId, set }),
  );
}

export function* deleteSlackModelKeySteps(q: Q, workspaceId: string) {
  const { slackModelKey } = q.t;
  yield* q.exec(q.orm.delete(slackModelKey).where(eq(slackModelKey.workspaceId, workspaceId)));
}

export function* slackModelUsageWindowSteps(
  q: Q,
  workspaceId: string,
  hourSince: number,
  daySince: number,
) {
  const { slackModelUsage: u } = q.t;
  const requests = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(u)
      .where(and(eq(u.workspaceId, workspaceId), eq(u.sent, true), gte(u.startedAt, hourSince))),
  );
  const tokens = yield* q.one(
    q.orm
      .select({ n: sum(u.totalTokens).mapWith(Number) })
      .from(u)
      .where(and(eq(u.workspaceId, workspaceId), gte(u.startedAt, daySince))),
  );
  const running = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(u)
      .where(
        and(eq(u.workspaceId, workspaceId), eq(u.status, "running"), gte(u.startedAt, daySince)),
      ),
  );
  return { requests: requests?.n ?? 0, tokens: tokens?.n ?? 0, running: running?.n ?? 0 };
}

export function* insertSlackModelUsageSteps(q: Q, row: NewSlackModelUsageRow) {
  const { slackModelUsage: u } = q.t;
  const rows = yield* q.all(
    q.orm.insert(u).values(row).onConflictDoNothing().returning({ requestId: u.requestId }),
  );
  return rows.length > 0;
}

export function* finishSlackModelUsageSteps(
  q: Q,
  requestId: string,
  attempt: number,
  finish: SlackModelUsageFinish,
) {
  const { slackModelUsage: u } = q.t;
  yield* q.exec(
    q.orm
      .update(u)
      .set(finish)
      .where(and(eq(u.requestId, requestId), eq(u.attempt, attempt), eq(u.status, "running"))),
  );
}

export function* slackModelUsageSteps(q: Q, requestId: string) {
  const { slackModelUsage: u } = q.t;
  return yield* q.all(q.orm.select().from(u).where(eq(u.requestId, requestId)).orderBy(u.attempt));
}
