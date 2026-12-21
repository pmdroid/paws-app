import { afterEach, expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  getWorkItemSteps,
  linearSessionForQuestionSteps,
  openPawsStore,
  pawsSessionForLinearSessionSteps,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
} from "../src/db";
import { askSteps, findOpenQuestionSteps } from "../src/questions";
import { renderWorkBrief } from "../src/core";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

async function openStore() {
  const { db, close } = await tempStore();
  openStores.push(close);
  return db;
}

async function migratedBefore(dir: string, tag: string) {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === tag),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  return { store: postgresDb(pg), close: () => client.close() };
}

test("work with no outside issue gets its own Paws session, and its question is stored and found by it", async () => {
  const db = await openStore();
  await seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id: "native",
      delegationId: "native-delegation",
      title: "Tidy the README",
      state: "running",
      position: 0,
      branchName: "paws/native",
      createdAt: 1,
    }),
  );
  const item = (await db.run((q) => getWorkItemSteps(q, "native")))!;
  expect(item.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(item.sessionKey).toBeNull();
  expect(item.linearIssueId).toBeNull();
  expect(item.issue).toBeNull();
  expect(item.key).toBe("native");

  const asked = await db.transaction((q) =>
    askSteps(
      q,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "clarification",
      "Which README section should go first?",
      { now: 10 },
    ),
  );
  expect(asked.status).toBe("asked");
  const found = await db.run((q) => findOpenQuestionSteps(q, item.sessionId));
  expect(found?.id).toBe(asked.question.id);
  expect(found?.itemId).toBe("native");
  // Nothing is posted to Linear for work that has no Linear session.
  expect(
    await sqlRows(db, "SELECT op FROM outbox WHERE target = 'linear' AND op = 'elicitation'"),
  ).toEqual([]);
  expect(await db.run((q) => linearSessionForQuestionSteps(q, found!))).toBeNull();
});

test("work bound to a Linear agent session asks there, and the Linear session finds its question", async () => {
  const db = await openStore();
  await seed(db, (q) =>
    q.orm.insert(q.t.workItem).values({
      id: "linear-item",
      delegationId: "linear-delegation",
      linearIssueId: "issue-1",
      linearIdentifier: "PAS-1",
      issueProvider: "linear",
      issueExternalId: "issue-1",
      issueKey: "PAS-1",
      sessionKey: "linear-session-1",
      sessionId: "linear-session-1",
      title: "Fix the login",
      state: "running",
      position: 0,
      branchName: "paws/pas-1",
      createdAt: 1,
    }),
  );
  const item = (await db.run((q) => getWorkItemSteps(q, "linear-item")))!;
  expect(item.issue).toEqual({
    provider: "linear",
    externalId: "issue-1",
    key: "PAS-1",
  });
  expect(item.key).toBe("PAS-1");
  const asked = await db.transaction((q) =>
    askSteps(
      q,
      { itemId: item.id, runId: null, sessionId: item.sessionId },
      "clarification",
      "Should the login keep the old redirect?",
      { now: 10 },
    ),
  );
  const paws = await db.run((q) => pawsSessionForLinearSessionSteps(q, "linear-session-1"));
  expect(paws).toBe(item.sessionId);
  expect((await db.run((q) => findOpenQuestionSteps(q, paws)))?.id).toBe(asked.question.id);
  expect(await db.run((q) => linearSessionForQuestionSteps(q, asked.question))).toBe(
    "linear-session-1",
  );
  expect(
    await sqlRows<{ ordering_key: string }>(
      db,
      "SELECT ordering_key FROM outbox WHERE target = 'linear' AND op = 'elicitation'",
    ),
  ).toEqual([{ ordering_key: "linear-session-1" }]);
});

test("a brief for work with no outside issue names Paws as its source", () => {
  const text = renderWorkBrief({
    issue: {
      source: null,
      issueId: "01NATIVE",
      identifier: "01NATIVE",
      title: "Tidy the README",
      description: "",
      acceptanceCriteria: null,
    },
    epic: null,
  });
  expect(text).toContain("Source: Paws; work ID: 01NATIVE");
  expect(text).not.toContain("Linear");
});

test("migrating keeps Linear links, open questions and in-flight runs, and gives each item a Paws session", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir, "0163_issue_ref_and_paws_session");
  await sqlRun(
    old.store,
    `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, session_key, title, state, branch_name, position, created_at, current_run_id)
     VALUES ('running-item', 'delegation', 'issue-7', 'PAS-7', 'linear-session-7', 'Fix the login', 'awaiting_input', 'paws/pas-7', 0, 1, NULL),
            ('old-item', 'delegation', 'issue-8', 'PAS-8', NULL, 'Old work', 'completed', 'paws/pas-8', 1, 1, NULL)`,
  );
  await sqlRun(
    old.store,
    `INSERT INTO run (id, item_id, kind, agent, status, created_at, updated_at)
     VALUES ('run-7', 'running-item', 'implement', 'claude', 'active', 2, 2)`,
  );
  await sqlRun(
    old.store,
    `UPDATE work_item SET current_run_id = 'run-7' WHERE id = 'running-item'`,
  );
  await sqlRun(
    old.store,
    `INSERT INTO question (id, item_id, run_id, session_id, kind, body, status, created_at)
     VALUES ('question-7', 'running-item', 'run-7', 'linear-session-7', 'agent', 'Keep the redirect?', 'open', 3)`,
  );
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    const store = migrated.store;
    const running = (await store.run((q) => getWorkItemSteps(q, "running-item")))!;
    expect(running.sessionId).toBe("linear-session-7");
    expect(running.sessionKey).toBe("linear-session-7");
    expect(running.linearIssueId).toBe("issue-7");
    expect(running.issue).toEqual({
      provider: "linear",
      externalId: "issue-7",
      key: "PAS-7",
    });
    expect(running.currentRunId).toBe("run-7");
    expect(running.state).toBe("awaiting_input");
    expect((await store.run((q) => findOpenQuestionSteps(q, running.sessionId)))?.id).toBe(
      "question-7",
    );
    expect(
      (
        await store.run(function* (q) {
          return yield* findOpenQuestionSteps(
            q,
            yield* pawsSessionForLinearSessionSteps(q, "linear-session-7"),
          );
        })
      )?.id,
    ).toBe("question-7");

    const completed = (await store.run((q) => getWorkItemSteps(q, "old-item")))!;
    expect(completed.sessionId).toBe("old-item");
    expect(completed.issue?.key).toBe("PAS-8");
    expect(await sqlRows(store, "SELECT status FROM run WHERE id = 'run-7'")).toEqual([
      { status: "active" },
    ]);
  } finally {
    await migrated.close();
  }
});

test("a writer that leaves the Paws session out gets the Linear session, or the item id", async () => {
  const db = await openStore();
  await sqlRun(
    db,
    `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, session_key, title, state, branch_name, position, created_at)
     VALUES ('bound', 'delegation', 'issue-9', 'PAS-9', 'linear-session-9', 'Bound', 'queued', 'paws/pas-9', 0, 1),
            ('unbound', 'delegation', 'issue-10', 'PAS-10', NULL, 'Unbound', 'queued', 'paws/pas-10', 1, 1)`,
  );
  expect((await db.run((q) => getWorkItemSteps(q, "bound")))!.sessionId).toBe("linear-session-9");
  expect((await db.run((q) => getWorkItemSteps(q, "unbound")))!.sessionId).toBe("unbound");
  await sqlRun(db, `UPDATE work_item SET session_key = 'linear-session-10' WHERE id = 'unbound'`);
  expect((await db.run((q) => getWorkItemSteps(q, "unbound")))!.sessionId).toBe(
    "linear-session-10",
  );
});
