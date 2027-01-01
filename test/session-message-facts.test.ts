import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  interimResponseSteps,
  lastPostSequenceSteps,
  openedSessionsSteps,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  pruneSentOutboxSteps,
  pullRequestOpenPostedSteps,
  pullRequestPostedSteps,
  sessionFinishedSteps,
  sessionProgressRowSteps,
  type Db,
} from "../src/db";
import { createLinearSessionProgress } from "../src/loop";
import { activityFacts, oldAbout, outboxFacts } from "./message-keys";

const MIGRATIONS = readMigrationFiles({ migrationsFolder: PG_MIGRATIONS_FOLDER });
const FACTS = MIGRATIONS.findIndex(({ sql }) =>
  sql.some((statement) => statement.includes('CREATE TABLE "session_progress"')),
);

type Post = { item: string; session: string; kind: string; key: string };

/* Invariant: Each list is one item's posts in the order that Paws saved them. */
const SCENARIOS: Record<string, readonly (readonly [kind: string, key: string])[]> = {
  quiet: [["thought", "post:update:quiet:run:0:1"]],
  opened: [["thought", "post:pull-request-opened:opened:0"]],
  ready: [["response", "outbox:pull-request-ready:ready:0"]],
  failed: [
    ["thought", "post:pull-request-opened:failed:0"],
    ["error", "outbox:fail:failed:3:boom"],
  ],
  retried: [
    ["thought", "post:pull-request-opened:retried:0"],
    ["error", "post:fail:retried:3:boom"],
    ["thought", "post:pull-request-opened:retried:1"],
  ],
  limited: [
    ["response", "post:pull-request-ready:limited:0"],
    ["error", "outbox:cap:limited:4:time"],
  ],
  stopped: [
    ["thought", "post:pull-request-opened:stopped:0"],
    ["response", "outbox:command:stop:session-stopped:1"],
  ],
  restarted: [
    ["thought", "post:pull-request-opened:restarted:0"],
    ["thought", "post:runless:restarted:5"],
  ],
  closed: [
    ["thought", "post:pull-request-opened:closed:0"],
    ["response", "outbox:closed:closed:v4"],
  ],
  merged: [
    ["thought", "post:pull-request-opened:merged:0"],
    ["response", "outbox:merged:merged:0"],
  ],
  answered: [
    ["thought", "post:pull-request-opened:answered:0"],
    ["response", "post:reply:answered:1"],
    ["response", "post:reply:answered:12"],
    ["response", "post:reply:answered:run:0:99"],
  ],
  parent: [
    ["thought", "post:pull-request-opened:parent:0"],
    ["response", "merged:split:one"],
  ],
  twin: [["action", "paws-action:message:twin:user:1"]],
  other: [
    ["thought", "post:disk-full:other:1700000000000"],
    ["thought", "outbox:linear-comments-waiting:other:1700000000500"],
    ["thought", "post:run-other:acp:4"],
    ["action", "paws-action:message-queued:other:user:mirror:linear:activity:a-1"],
    ["action", "paws-action:message-refused:other:user:2"],
  ],
};
const sessionOf = (item: string) => (item === "twin" ? "session-opened" : `session-${item}`);
const POSTS: Post[] = Object.entries(SCENARIOS).flatMap(([item, posts]) =>
  posts.map(([kind, key]) => ({ item, session: sessionOf(item), kind, key })),
);

const OUTBOX = [
  "merged:merged:0",
  "merged:split:one",
  "closed:closed:v4",
  "closed:completed:closed",
  "fail:failed:3:boom",
  "cap:limited:4:time",
  "command:stop:session-stopped:1",
  "paws-answer:q1",
  "pull-request-ready:ready:0",
  "pull-request-opened:opened:0",
  "parent-summary:parent",
  "link-ask-reminder:q1",
  "paused-runner:quiet:1",
  "opened:pr:7",
  "ready:verdict:abc:accepted",
  "run-other:turn-1",
  "retry:failed:3",
];
const OWNERS = new Set([...Object.keys(SCENARIOS), "run-other"]);

/* Why: The functions as they were while they read the keys. */
const postKey = (key: string) => /^(?:post|outbox):(.*)$/s.exec(key)?.[1];
const old = {
  about: (post: Post) => {
    const key = postKey(post.key);
    return key === undefined ? undefined : oldAbout(key);
  },
  open(item: string) {
    const last = (about: readonly string[]) =>
      POSTS.findLastIndex((post) => post.item === item && about.includes(old.about(post) ?? ""));
    const opened = last(["opened", "ready"]);
    return opened >= 0 && last(["merged", "closed", "failed", "limit", "stopped"]) < opened;
  },
  posted: (session: string) =>
    POSTS.some(
      (post) => post.session === session && ["opened", "ready"].includes(old.about(post) ?? ""),
    ),
  finished: (item: string) =>
    POSTS.some(
      (post) =>
        post.item === item &&
        post.kind === "response" &&
        /^(outbox|post):(pull-request-ready:|merged:|closed:|command:stop:)/.test(post.key),
    ),
  everOpened: (item: string) =>
    POSTS.some((post) => post.item === item && post.key.startsWith("post:pull-request-opened:")),
  sequence: (item: string, prefix: string) =>
    Math.max(
      0,
      ...POSTS.flatMap((post) => {
        const key = postKey(post.key);
        if (post.item !== item || !key?.startsWith(prefix)) return [];
        const suffix = key.slice(prefix.length);
        return /^\d+$/.test(suffix) ? [Number(suffix)] : [];
      }),
    ),
};

const AGENT_STEPS = [
  { content: "Read export code", status: "completed" },
  { content: "Implement CSV", status: "inProgress" },
];
const HOST_PLAN = [
  "Verify changes",
  "Open pull request",
  "Wait for GitHub CI",
  "Merge verified changes",
].map((content) => ({ content, status: "pending" }));
const WAITS = [{ content: "Wait for a runner", status: "completed" }];
const PLAN = [...WAITS, ...AGENT_STEPS, ...HOST_PLAN];

let client: PGlite;
let db: Db;

async function apply(index: number) {
  for (const statement of MIGRATIONS[index]!.sql) await client.exec(statement);
}

async function insert(table: string, row: Record<string, unknown>) {
  const names = Object.keys(row);
  await client.query(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
    Object.values(row),
  );
}

beforeAll(async () => {
  client = new PGlite({ extensions: { citext } });
  for (let index = 0; index < FACTS; index++) await apply(index);
  await client.exec("SET session_replication_role = replica");
  for (const id of Object.keys(SCENARIOS))
    await insert("work_item", {
      ...{ id, delegation_id: `delegation-${id}`, title: id, state: "running" },
      ...{ branch_name: `paws/${id}`, position: 0, created_at: 0, session_id: sessionOf(id) },
      ...{ issue_provider: "tracker", issue_external_id: id, issue_key: id },
    });
  await insert("run", {
    ...{ id: "run-other", item_id: "other", kind: "implement", agent: "claude" },
    ...{ status: "ended", created_at: 0, updated_at: 0 },
  });
  for (const [index, post] of POSTS.entries())
    await insert("session_activity", {
      ...{ session_id: post.session, item_id: post.item, kind: post.kind },
      ...{ body: post.key, source_key: post.key, created_at: index },
    });
  const outbox = { target: "linear", op: "activity", created_at: 1, payload: "{}" };
  for (const key of [...OUTBOX, "reviewer-fault:claude:opus:failed:8"])
    await insert("outbox", { ...outbox, idempotency_key: key, status: "sent", sent_at: 1 });
  const plan = (content: string, status = "pending") =>
    JSON.stringify({
      ...{ sessionId: "session-opened", identifier: "PAS-1", agentSteps: AGENT_STEPS },
      ...{ hostPlan: HOST_PLAN, phase: "implementing", restartVersion: 4, waits: WAITS },
      plan: [{ content, status }, ...PLAN.slice(1)],
    });
  const noSource = { status: "dropped", error: "This work has no source to post to." };
  for (const [index, row] of [
    { payload: plan("Older"), status: "sent" },
    { payload: plan("Wait for a runner", "completed"), ...noSource },
    { payload: plan("Refused"), status: "dropped", error: "Rejected by the persisted fence." },
    { payload: plan("Old generation"), status: "sent", delivery_generation: 1 },
    { payload: plan("Sibling").replace("PAS-1", "PAS-2"), status: "pending" },
  ].entries())
    await insert("outbox", {
      ...outbox,
      ...{ op: "linear.session.plan", ordering_key: "session-opened" },
      ...{ idempotency_key: `plan-${index}`, ...row },
    });
  await insert("session_mirror_inbound", {
    ...{ dedupe_key: "linear:activity:a-1", instance: "linear", event_id: "activity:a-1" },
    ...{ session_id: "session-other", kind: "message", actor_id: "u" },
    ...{ occurred_at_ms: 1, received_at: 1 },
  });
  await insert("session_message", {
    ...{ id: "m-1", item_id: "other", session_id: "session-other", workspace_id: "w" },
    ...{ user_id: "user", body: "Hi", sequence: 1, created_at: 1, updated_at: 1 },
    request_key: "other:user:mirror:linear:activity:a-1",
  });
  for (const [event_id, kind] of [
    ["activity:outbox:fresh-budget:other:1", "thought"],
    ["activity:post:update:other:run:0:1", "thought"],
    ["activity:post:update:other:run:0:2", "action"],
    ["activity:outbox:split-filed:1", "response"],
    ["activity:reply:remaining:other", "response"],
    ["activity:post:reading", "thought"],
    ["activity:paws-action:message:other:user:mirror:linear:activity:a-1", "action"],
  ])
    await insert("session_mirror_event", {
      ...{ event_id, kind, provider: "linear", session_id: "session-other", item_id: "other" },
      ...{ issue_external_id: "i", issue_key: "I-1", payload: '{"body":"x"}', occurred_at: 1 },
    });
  await apply(FACTS);
  for (let index = FACTS + 1; index < MIGRATIONS.length; index++) await apply(index);
  db = postgresDb(drizzle({ client, schema: pgSchema }));
}, 60_000);
afterAll(() => client.close());

describe("rows from before Paws saved what a message is about", () => {
  test("each message gets its facts once", async () => {
    const { rows } = await client.query<Record<string, string | null>>(
      "SELECT source_key, about, author FROM session_activity ORDER BY id",
    );
    expect(rows).toEqual(
      POSTS.map(({ key }) => ({
        ...{ source_key: key, about: null, author: null },
        ...activityFacts(key),
      })),
    );
  });

  test("each outbox row gets its facts once", async () => {
    const { rows } = await client.query<{ idempotency_key: string; payload: unknown }>(
      "SELECT idempotency_key, about, concerns, kept, payload FROM outbox WHERE op = 'activity' ORDER BY id",
    );
    expect(rows.slice(0, -1)).toEqual(
      OUTBOX.map((key) => ({
        ...{ idempotency_key: key, about: null, concerns: null, kept: false },
        ...outboxFacts(key, (id) => OWNERS.has(id)),
      })),
    );
    expect(rows.at(-1)).toMatchObject({ payload: { reviewerFault: "claude:opus" } });
  });

  test("the saved facts give the answers that the keys gave", async () => {
    for (const item of Object.keys(SCENARIOS)) {
      const now = await db.run(function* (q) {
        return {
          open: yield* pullRequestOpenPostedSteps(q, item),
          posted: yield* pullRequestPostedSteps(q, sessionOf(item)),
          finished: yield* sessionFinishedSteps(q, item),
          interim: yield* interimResponseSteps(q, item),
          closing: yield* interimResponseSteps(q, item, "merged"),
          replies: yield* lastPostSequenceSteps(q, item, `reply:${item}`),
          acp: yield* lastPostSequenceSteps(q, item, `run-${item}:acp`),
          disk: yield* lastPostSequenceSteps(q, item, `disk-full:${item}`),
          comments: yield* lastPostSequenceSteps(q, item, `linear-comments-waiting:${item}`),
        };
      });
      expect({ item, ...now }).toEqual({
        item,
        open: old.open(item),
        posted: old.posted(sessionOf(item)),
        finished: old.finished(item),
        interim: old.everOpened(item) && !old.finished(item),
        closing: false,
        replies: old.sequence(item, `reply:${item}:`),
        acp: old.sequence(item, `run-${item}:acp:`),
        disk: old.sequence(item, `disk-full:${item}:`),
        comments: old.sequence(item, `linear-comments-waiting:${item}:`),
      });
    }
    const waiting = await db.run((q) => openedSessionsSteps(q));
    expect(waiting.map((session) => session.itemId).sort()).toEqual(
      POSTS.filter((post) => post.key.startsWith("post:pull-request-opened:"))
        .map((post) => post.item)
        .filter((item) => !old.finished(item))
        .sort(),
    );
    expect(old.open("retried")).toBe(true);
    expect(old.open("failed")).toBe(false);
  });

  test("a session goes on from its newest plan, with the agent's own steps", async () => {
    const owner = { sessionId: "session-opened", generation: 0, identifier: "PAS-1" };
    expect(await db.run((q) => sessionProgressRowSteps(q, owner))).toEqual({
      ...{ plan: PLAN, agentSteps: AGENT_STEPS, hostPlan: HOST_PLAN, waits: WAITS },
      ...{ phase: "implementing", restartVersion: 4 },
    } as never);
    const progress = await createLinearSessionProgress(db, "session-opened", "PAS-1", () => 9);
    expect(await progress.keepalive(null)).toBe("Step 2 of 2: Implement CSV.");
    const { rows } = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM session_progress",
    );
    expect(rows[0]!.n).toBe(3);
  });

  test("messages on their way to a mirror carry their kind", async () => {
    const { rows } = await client.query<{ payload: string }>(
      "SELECT payload FROM session_mirror_event ORDER BY id",
    );
    const origin = { instance: "linear", eventId: "activity:a-1" };
    expect(rows.map((row) => JSON.parse(row.payload))).toEqual([
      { body: "x", detail: "quiet" },
      { body: "x", detail: "detailed" },
      { body: "x" },
      { body: "x", pawsLinks: true },
      { body: "x", pawsLinks: true },
      { body: "x" },
      { body: "x", origin },
    ]);
    expect((await client.query("SELECT origin FROM session_message")).rows).toEqual([{ origin }]);
  });

  test("kept rows stay after sending and the others go", async () => {
    await client.exec("UPDATE outbox SET ordering_key = NULL WHERE op = 'activity'");
    await db.run((q) => pruneSentOutboxSteps(q, 100, 1000));
    const { rows } = await client.query<{ idempotency_key: string }>(
      "SELECT idempotency_key FROM outbox WHERE op = 'activity' ORDER BY id",
    );
    expect(rows.map((row) => row.idempotency_key)).toEqual(
      OUTBOX.filter((key) => outboxFacts(key).kept),
    );
  });
});
