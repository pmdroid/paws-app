import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND, type WorkCommand } from "../src/core";
import {
  enqueueCommand,
  applyWorkCommandSteps,
  applyCommandRowsSteps,
  pauseFromTrackerSteps,
  getWorkItemSteps,
  submitCommandSteps,
  drainCommandsSteps,
  listOutbox,
} from "../src/db";
import { describePglite, insertWorkItem, seed } from "./pglite-fixtures";
import { labelledDb } from "./source-fresh-start";

describePglite((open) => {
  test("a command is enqueued once per type, item and request time", async () => {
    const { db, close } = await open();
    try {
      const command: WorkCommand = {
        type: "stop",
        itemId: "item",
        source: "dashboard",
        requestedAt: 10,
      };
      const first = await enqueueCommand(db, command);
      expect(await enqueueCommand(db, command, 20)).toBe(first);
      expect(await enqueueCommand(db, { ...command, requestedAt: 11 })).not.toBe(first);
      const jobs = await db.run((q) =>
        q.all(
          q.orm
            .select({ jobKey: q.t.job.jobKey, priority: q.t.job.priority, runAt: q.t.job.runAt })
            .from(q.t.job)
            .where(eq(q.t.job.queue, JOB_KIND.command))
            .orderBy(q.t.job.runAt),
        ),
      );
      expect(jobs).toEqual([
        { jobKey: "cmd:stop:item:10", priority: 0, runAt: 10 },
        { jobKey: "cmd:stop:item:11", priority: 0, runAt: 11 },
      ]);
    } finally {
      await close();
    }
  });
});

describePglite((open) => {
  test("cancelled work names the tracker it was cancelled from", async () => {
    const { db: store, close } = await open();
    try {
      const saved = (sourceName: string) => ({
        issue: {
          ...{ source: null, sourceName, issueId: "issue", identifier: "WID-1" },
          ...{ title: "Sort widgets", description: null, acceptanceCriteria: null },
        },
        epic: null,
      });
      const cases = [
        ["jira", saved("Old name"), "jira", "Cancelled from Jira."],
        ["removed", saved("Track-it"), "removed", "Cancelled from Track-it."],
        ["unnamed", null, "unnamed", "Cancelled from the issue."],
        ["jira", saved("Jira"), "dashboard", "Cancelled from Paws."],
        [null, null, "dashboard", "Cancelled from Paws."],
      ] as const;
      const db = labelledDb(store, { jira: "Jira" });
      for (const [index, [provider, brief, source, text]] of cases.entries()) {
        const itemId = `item-${index}`;
        await insertWorkItem(db, itemId);
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({
              ...{ sessionKey: null, linearIssueId: null, linearIdentifier: null },
              ...(provider === null
                ? {}
                : { issueProvider: provider, issueExternalId: itemId, issueKey: `WID-${index}` }),
              ...(brief ? { brief } : {}),
            })
            .where(eq(q.t.workItem.id, itemId)),
        );
        expect(
          await db.transaction((q) =>
            applyWorkCommandSteps(q, { type: "cancel", itemId, source, requestedAt: 10 }, 12),
          ),
        ).toEqual({ applied: true });
        const [said] = await listOutbox(db, itemId);
        expect((said!.payload as { body: string }).body).toStartWith(text);
      }
    } finally {
      await close();
    }
  });

  test("command transactions pause, cancel and take over on PGlite", async () => {
    const { db, close } = await open();
    try {
      for (const id of ["pause", "cancel"]) await insertWorkItem(db, id);
      const stop = (itemId: string): WorkCommand => ({
        type: "stop",
        itemId,
        source: "linear",
        requestedAt: 10,
      });
      expect(await db.transaction((q) => applyWorkCommandSteps(q, stop("pause")))).toEqual({
        applied: true,
      });
      const paused = (await db.run((q) => getWorkItemSteps(q, "pause")))!;
      expect(paused.state).toBe("paused");
      expect(await db.transaction((q) => pauseFromTrackerSteps(q, paused, 11))).toEqual({
        applied: true,
      });
      expect(
        await db.transaction((q) =>
          applyCommandRowsSteps(q, { ...stop("cancel"), type: "cancel" }, 12, undefined, {}),
        ),
      ).toEqual({ applied: true });
      expect((await db.run((q) => getWorkItemSteps(q, "cancel")))?.state).toBe("cancelled");
    } finally {
      await close();
    }
  });
  test("submit and drain deliver completed commands", async () => {
    const { db, close } = await open();
    try {
      await insertWorkItem(db, "item");
      const command: WorkCommand = {
        type: "stop",
        itemId: "item",
        source: "dashboard",
        requestedAt: 10,
      };
      const delivered: WorkCommand[] = [];
      expect(
        await db.run((q) =>
          submitCommandSteps(
            q,
            command,
            (c) => delivered.push(c),
            () => {},
          ),
        ),
      ).toEqual({ applied: true });
      expect(delivered).toEqual([command]);
      expect(await db.run((q) => drainCommandsSteps(q, () => {}, 11))).toBe(0);
    } finally {
      await close();
    }
  });
});
