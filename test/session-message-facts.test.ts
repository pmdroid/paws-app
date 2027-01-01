import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  interimResponseSteps,
  openedSessionsSteps,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  pruneSentOutboxSteps,
  pullRequestOpenPostedSteps,
  pullRequestPostedSteps,
  sessionFinishedSteps,
  sessionProgressRowSteps,
} from "../src/db";

/* Invariant: Each list is one item's posts in the order that Paws saved them. A response has a `!`. */
const POSTS: Record<string, string[]> = {
  quiet: ["post:update:x", "paws-action:message:x", "post:disk-full:x"],
  opened: ["post:pull-request-opened:x"],
  responded: ["!post:pull-request-opened:x"],
  queued: ["outbox:pull-request-opened:x"],
  answered: ["post:pull-request-opened:x", "!outbox:pull-request-opened:x"],
  ready: ["!outbox:pull-request-ready:x"],
  failed: ["post:pull-request-opened:x", "outbox:fail:x"],
  retried: ["post:pull-request-opened:x", "post:fail:x", "post:pull-request-opened:y"],
  limited: ["!post:pull-request-ready:x", "outbox:cap:x"],
  stopped: ["post:pull-request-opened:x", "!outbox:command:stop:x"],
  closed: ["post:pull-request-opened:x", "!outbox:closed:x"],
  merged: ["post:pull-request-opened:x", "!outbox:merged:x"],
  parent: ["post:pull-request-opened:x", "!merged:split:x"],
  twin: ["paws-action:message-queued:x", "outbox:linear-comments-waiting:x"],
};
const sessionOf = (item: string) => (item === "twin" ? "s-opened" : `s-${item}`);
const KEPT =
  "merged closed pull-request-ready parent-summary link-ask-reminder paused-runner".split(" ");
const NOT_KEPT = ["fail", "cap", "command:stop", "paws-answer", "link-ask"];

/* Why: The answers as the keys gave them. */
const OPEN = /^!?(post|outbox):pull-request-(ready|opened):/;
const ENDED = /^!?(post|outbox):(merged|closed|fail|cap|command:stop):/;
const FINAL = /^!(post|outbox):(pull-request-ready|merged|closed|command:stop):/;
function old(item: string) {
  const keys = POSTS[item]!;
  const opened = keys.findLastIndex((key) => OPEN.test(key));
  const open = opened >= 0 && keys.findLastIndex((key) => ENDED.test(key)) < opened;
  const finished = keys.some((key) => FINAL.test(key));
  const waits = !finished && keys.some((key) => /^!?post:pull-request-opened:/.test(key));
  const session = Object.keys(POSTS).filter((other) => sessionOf(other) === sessionOf(item));
  const posted = session.some((other) => POSTS[other]!.some((key) => OPEN.test(key)));
  return { open, posted, finished, interim: waits, waits };
}

test("old rows get their facts once, and each answer stays the same", async () => {
  const migrations = readMigrationFiles({ migrationsFolder: PG_MIGRATIONS_FOLDER });
  const facts = migrations.findIndex(({ sql }) => sql.join().includes('TABLE "session_progress"'));
  const client = new PGlite({ extensions: { citext } });
  const apply = async (from: number, to?: number) => {
    for (const { sql } of migrations.slice(from, to))
      for (const statement of sql) await client.exec(statement);
  };
  const insert = (table: string, row: Record<string, unknown>) =>
    client.query(
      `INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map((_, at) => `$${at + 1}`)})`,
      Object.values(row),
    );
  await apply(0, facts);
  await client.exec("SET session_replication_role = replica");
  for (const [id, keys] of Object.entries(POSTS)) {
    const session_id = sessionOf(id);
    await insert("work_item", {
      ...{ id, delegation_id: id, title: id, state: "running", branch_name: id, position: 0 },
      ...{ issue_provider: "t", issue_external_id: id, issue_key: id, created_at: 0, session_id },
    });
    for (const key of keys) {
      const row = { kind: key[0] === "!" ? "response" : "thought", body: "x", created_at: 1 };
      const source_key = `${key.replace("!", "")}:${id}`;
      await insert("session_activity", { ...row, session_id, item_id: id, source_key });
    }
  }
  const outbox = { target: "linear", op: "activity", created_at: 1, payload: "{}", status: "sent" };
  for (const key of [...KEPT, ...NOT_KEPT, "reviewer-fault:a:b:i"])
    await insert("outbox", { ...outbox, idempotency_key: `${key}:x`, sent_at: 1 });
  const step = (content: string, status: string) => ({ content, status });
  const plan = (name: string) => [step(name, "pending")];
  const progress = {
    ...{ agentSteps: [step("Read", "completed"), step("Write", "inProgress")] },
    ...{ phase: "implementing", restartVersion: 4, waits: [step("Wait", "completed")] },
  };
  const rows = ["P-1 shown sent", "P-1 superseded dropped", "P-2 stopped dropped"];
  for (const [identifier, name, status] of rows.map((row) => row.split(" ")))
    await insert("outbox", {
      ...{ ...outbox, op: "linear.session.plan", ordering_key: "s-opened", status },
      idempotency_key: name,
      payload: JSON.stringify({ ...progress, identifier, plan: plan(name!) }),
    });
  await apply(facts);
  const db = postgresDb(drizzle({ client, schema: pgSchema }));

  const waiting = (await db.run(openedSessionsSteps)).map((session) => session.itemId);
  for (const item of Object.keys(POSTS)) {
    const now = await db.run(function* (q) {
      return {
        open: yield* pullRequestOpenPostedSteps(q, item),
        posted: yield* pullRequestPostedSteps(q, sessionOf(item)),
        finished: yield* sessionFinishedSteps(q, item),
        interim: yield* interimResponseSteps(q, item),
        waits: waiting.includes(item),
      };
    });
    expect({ item, ...now }).toEqual({ item, ...old(item) });
  }
  const said = await client.query(
    "SELECT string_agg(COALESCE(about, author), ' ' ORDER BY id) AS said FROM session_activity WHERE item_id IN ('quiet', 'twin')",
  );
  const told = "agent person_message disk_full person_message comments_waiting";
  expect(said.rows).toEqual([{ said: told }]);

  const saved = (identifier: string) =>
    db.run((q) => sessionProgressRowSteps(q, { sessionId: "s-opened", identifier }));
  const both = { plan: plan("shown"), cancels: plan("superseded") };
  expect(await saved("P-1")).toMatchObject({ ...progress, ...both } as never);
  expect(await saved("P-2")).toEqual({ cancels: plan("stopped") } as never);

  const noted = await client.query(
    "SELECT COALESCE(about, payload->>'reviewerFault') AS fact FROM outbox WHERE idempotency_key ~ '^(paws|review)' ORDER BY id",
  );
  expect(noted.rows).toEqual([{ fact: "answer" }, { fact: "a:b" }]);
  await db.run((q) => pruneSentOutboxSteps(q, 100, 1000));
  const left = await client.query(
    "SELECT idempotency_key AS key FROM outbox WHERE op = 'activity' ORDER BY id",
  );
  expect(left.rows).toEqual(KEPT.map((key) => ({ key: `${key}:x` })));
  await client.close();
}, 60_000);
