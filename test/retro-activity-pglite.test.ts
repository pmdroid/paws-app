import { expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  insertQueuedItem,
  migrationTags,
  PG_MIGRATIONS_FOLDER,
  readRetroActivity,
} from "../src/db";
import { describePglite, seed } from "./pglite-fixtures";

describePglite((open) => {
  test("retro activity reports two completed turns after a restart", async () => {
    const { db, close } = await open();
    try {
      const { id } = await insertQueuedItem(db, { sessionKey: "session" });
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.workspace).values({
            id: "ws",
            linearOrganizationId: "org",
            name: "Workspace",
            createdAt: 0,
          }),
        (q) =>
          q.orm.insert(q.t.linearSession).values({
            sessionId: "session",
            organizationId: "org",
            teamId: "team",
            createdAt: 0,
          }),
        (q) =>
          q.orm.insert(q.t.workspaceRepository).values({
            workspaceId: "ws",
            teamId: "team",
            repository: "acme/widgets",
          }),
        (q) =>
          q.orm.insert(q.t.workItemRepository).values({
            itemId: id,
            owner: "acme",
            repo: "widgets",
            remoteUrl: "https://github.com/acme/widgets.git",
          }),
      );
      await applyWorkItemEvent(db, id, "dispatched");
      await applyWorkItemEvent(db, id, "turn_ended");
      await expect(applyWorkItemEvent(db, id, "turn_ended")).rejects.toThrow("illegal_transition");
      await applyWorkItemEvent(db, id, "restart");
      await applyWorkItemEvent(db, id, "dispatched");
      await applyWorkItemEvent(db, id, "turn_ended");

      const snapshot = await readRetroActivity(db, {
        workspaceId: "ws",
        repositories: ["acme/widgets"],
        before: Date.now() + 1,
      });
      expect(snapshot.items.map((item) => item.counters.turnCount)).toEqual([2]);
    } finally {
      await close();
    }
  });

  test("an empty workspace's activity names the latest applied migration", async () => {
    const { db, close } = await open();
    try {
      const tags = migrationTags(PG_MIGRATIONS_FOLDER);
      const snapshot = await readRetroActivity(db, {
        workspaceId: "ws",
        repositories: ["acme/widgets"],
        before: 100,
      });
      expect(snapshot.schema).toEqual({
        latest: tags.at(-1)!,
        applied: tags.length,
      });
    } finally {
      await close();
    }
  });
});
