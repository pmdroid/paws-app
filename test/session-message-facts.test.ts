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
import { createLinearSessionProgress } from "../src/loop";
import { activityFacts } from "./message-keys";

/* Invariant: Each list is one item's posts in the order that Paws saved them. A response has a `!`. */
const POSTS: Record<string, string[]> = {
  quiet: ["post:update:x", "paws-action:message:x", "paws-action:message-refused:x"],
  opened: ["post:pull-request-opened:x"],
  queued: ["outbox:pull-request-opened:x"],
  ready: ["!outbox:pull-request-ready:x"],
  failed: ["post:pull-request-opened:x", "outbox:fail:x"],
  retried: ["post:pull-request-opened:x", "post:fail:x", "post:pull-request-opened:y"],
  limited: ["!post:pull-request-ready:x", "outbox:cap:x"],
  stopped: ["post:pull-request-opened:x", "!outbox:command:stop:x"],
  closed: ["post:pull-request-opened:x", "!outbox:closed:x"],
  merged: ["post:pull-request-opened:x", "!outbox:merged:x"],
  parent: ["post:pull-request-opened:x", "!merged:split:x"],
  twin: ["paws-action:message-queued:x"],
};
const sessionOf = (item: string) => (item === "twin" ? "s-opened" : `s-${item}`);
const KEPT = ["merged:x", "closed:x", "pull-request-ready:x", "parent-summary:x"].concat(
  ...["link-ask-reminder:x", "paused-runner:x"],
);
const NOT_KEPT = ["fail:x", "cap:x", "command:stop:x", "paws-answer:x", "reviewer-fault:a:b:i:8"];

/* Why: The answers as the keys gave them. */
const OPEN = /^(post|outbox):pull-request-(ready|opened):/;
const ENDED = /^(post|outbox):(merged|closed|fail|cap|command:stop):/;
const FINAL = /^!(post|outbox):(pull-request-ready|merged|closed|command:stop):/;
function old(item: string) {
  const keys = POSTS[item]!.map((key) => key.replace("!", ""));
  const opened = keys.findLastIndex((key) => OPEN.test(key));
  const finished = POSTS[item]!.some((key) => FINAL.test(key));
  const waits = keys.some((key) => key.startsWith("post:pull-request-opened:")) && !finished;
  const posted = Object.keys(POSTS).some(
    (other) =>
      sessionOf(other) === sessionOf(item) &&
      POSTS[other]!.some((key) => OPEN.test(key.replace("!", ""))),
  );
  const open = opened >= 0 && keys.findLastIndex((key) => ENDED.test(key)) < opened;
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
  const read = async (query: string) => (await client.query<Record<string, unknown>>(query)).rows;
  await apply(0, facts);
  await client.exec("SET session_replication_role = replica");

  for (const [id, keys] of Object.entries(POSTS)) {
    await insert("work_item", {
      ...{ id, delegation_id: id, title: id, state: "running", branch_name: id, position: 0 },
      ...{ created_at: 0, session_id: sessionOf(id) },
      ...{ issue_provider: "tracker", issue_external_id: id, issue_key: id },
    });
    for (const key of keys)
      await insert("session_activity", {
        ...{
          session_id: sessionOf(id),
          item_id: id,
          kind: key[0] === "!" ? "response" : "thought",
        },
        ...{ body: "x", source_key: `${key.replace("!", "")}:${id}`, created_at: 1 },
      });
  }
  const outbox = { target: "linear", op: "activity", created_at: 1, payload: "{}", status: "sent" };
  for (const idempotency_key of [...KEPT, ...NOT_KEPT])
    await insert("outbox", { ...outbox, idempotency_key, sent_at: 1 });
  const step = (content: string, status: string) => ({ content, status });
  const progress = {
    ...{ agentSteps: [step("Read", "completed"), step("Write", "inProgress")] },
    ...{ phase: "implementing", restartVersion: 4, waits: [step("Wait", "completed")] },
  };
  for (const [index, [name, row]] of Object.entries({
    older: { status: "sent" },
    newest: { status: "dropped", error: "Rejected by the persisted session fence." },
  }).entries())
    await insert("outbox", {
      ...{ ...outbox, op: "linear.session.plan", ordering_key: "s-opened", ...row },
      idempotency_key: `plan:${index}`,
      payload: JSON.stringify({ ...progress, identifier: "P-1", plan: [step(name, "pending")] }),
    });
  await insert("session_mirror_inbound", {
    ...{ dedupe_key: "a", instance: "linear", event_id: "activity:a", session_id: "s-quiet" },
    ...{ kind: "message", actor_id: "u", occurred_at_ms: 1, received_at: 1 },
  });
  await insert("session_message", {
    ...{ id: "m", item_id: "quiet", session_id: "s-quiet", workspace_id: "w", user_id: "u" },
    ...{ body: "Hi", sequence: 1, created_at: 1, updated_at: 1 },
    request_key: "quiet:u:mirror:linear:activity:a",
  });
  const origin = { instance: "linear", eventId: "activity:a" };
  const EVENTS = {
    "outbox:fresh-budget:x": { detail: "quiet" },
    "post:update:x": { detail: "detailed" },
    "outbox:split-filed:x": { pawsLinks: true },
    "reply:remaining:x": { pawsLinks: true },
    "post:reading": {},
    "paws-action:message:quiet:u:mirror:linear:activity:a": { origin },
  };
  for (const key of Object.keys(EVENTS))
    await insert("session_mirror_event", {
      ...{ event_id: `activity:${key}`, kind: "thought", provider: "linear", item_id: "quiet" },
      ...{ session_id: "s-quiet", issue_external_id: "i", issue_key: "I-1", payload: "{}" },
      occurred_at: 1,
    });
  await apply(facts);
  const db = postgresDb(drizzle({ client, schema: pgSchema }));

  expect(await read("SELECT source_key, about, author FROM session_activity ORDER BY id")).toEqual(
    Object.entries(POSTS)
      .flatMap(([id, keys]) => keys.map((key) => `${key.replace("!", "")}:${id}`))
      .map((key) => ({ source_key: key, about: null, author: null, ...activityFacts(key) })),
  );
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

  const owner = { sessionId: "s-opened", identifier: "P-1" };
  expect(await db.run((q) => sessionProgressRowSteps(q, owner))).toMatchObject({
    ...progress,
    plan: [step("newest", "pending")],
  } as never);
  const restarted = await createLinearSessionProgress(db, "s-opened", "P-1");
  expect(await restarted.keepalive(null)).toBe("Step 2 of 2: Write.");

  const events = await read("SELECT payload FROM session_mirror_event ORDER BY id");
  expect(events.map((row) => JSON.parse(row["payload"] as string))).toEqual(Object.values(EVENTS));
  expect(await read("SELECT origin FROM session_message")).toEqual([{ origin }]);
  expect(
    await read(
      "SELECT about, payload FROM outbox WHERE idempotency_key ~ '^(paws|review)' ORDER BY id",
    ),
  ).toEqual([
    { about: "answer", payload: {} },
    { about: null, payload: { reviewerFault: "a:b" } },
  ]);
  await db.run((q) => pruneSentOutboxSteps(q, 100, 1000));
  const left = await read("SELECT idempotency_key FROM outbox WHERE op = 'activity' ORDER BY id");
  expect(left.map((row) => row["idempotency_key"])).toEqual(KEPT);
  await client.close();
}, 60_000);
