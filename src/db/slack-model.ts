import { and, eq, sql } from "drizzle-orm";
import type { Q } from "./db";
import type { slackModelSetting as slackModelSettingTable } from "./schema-pg";

export type SlackModelSettingRow = typeof slackModelSettingTable.$inferSelect;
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

export function* slackModelKeySteps(q: Q, workspaceId: string) {
  const { slackModelKey } = q.t;
  const row = yield* q.one(
    q.orm.select().from(slackModelKey).where(eq(slackModelKey.workspaceId, workspaceId)),
  );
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
