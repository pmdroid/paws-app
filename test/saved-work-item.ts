import { isTerminalWorkItemState } from "../src/core";
import {
  getWorkItem,
  insertStartedRunSteps,
  pgSchema,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { seed } from "./pglite-fixtures";
import { seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE } from "./start-work";

type SavedWorkItem = {
  id: string;
  title?: string;
  now?: number;
  /* Why: The key a tracker plugin gave the issue. Left out, the work was started in Paws. */
  issueKey?: string;
  set?: Partial<typeof pgSchema.workItem.$inferInsert>;
  start?: Partial<typeof pgSchema.workStart.$inferInsert>;
};

/* Why: The rows of started work, for a test that puts the item in a state by hand. A test that runs the work uses `attachTestWork`. */
export async function insertSavedWork(db: Db, input: SavedWorkItem): Promise<WorkItemRecord> {
  const now = input.now ?? 0;
  await seedTestWorkspace(db);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItem).values({
        id: input.id,
        delegationId: `work-${input.id}`,
        title: input.title ?? "Work item",
        state: "queued",
        branchName: `paws/${input.id}`,
        position: 0,
        createdAt: now,
        ownerUserId: TEST_STARTER,
        ...(input.issueKey
          ? {
              issueProvider: "tracker",
              issueExternalId: `issue-${input.id}`,
              issueKey: input.issueKey,
              issueInstance: "tracker",
            }
          : { pawsKey: input.id }),
        ...input.set,
      }),
    (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: input.id,
        workspaceId: TEST_WORKSPACE,
        idempotencyKey: `start:${input.id}`,
        mode: "code",
        proposedBy: TEST_STARTER,
        proposedAt: now,
        startedBy: TEST_STARTER,
        startedAt: now,
        ...input.start,
      }),
  );
  const item = (await getWorkItem(db, input.id))!;
  if (item.state !== "proposed" && !isTerminalWorkItemState(item.state))
    await db.transaction((q) => insertStartedRunSteps(q, item.id, now));
  return item;
}

/* Why: Another member of the test workspace, who did not start the work. */
export async function addTestMember(
  db: Db,
  id: string,
  now = 0,
  role: "admin" | "member" = "member",
): Promise<void> {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id,
        githubId: [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 1e9, 7),
        name: id,
        email: `${id}@example.invalid`,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: TEST_WORKSPACE,
        userId: id,
        role,
        source: "invite",
        active: 1,
        checkedAt: now,
      }),
  );
}
