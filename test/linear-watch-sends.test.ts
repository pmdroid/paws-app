import { afterEach, expect, test } from "bun:test";
import { enqueueOutboxOnce, linearWatchSummarySteps, type Db } from "../src/db";
import { recordEndedLinearSends } from "../src/linear";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.parse("2026-12-21T12:00:00.000Z");
const NOW = START + 60 * MINUTE;
const PULL = "https://github.com/acme/app/pull/7";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Work the old path finished, with everything it sent to Linear for it. */
async function finished(
  options: { without?: string; createdAt?: number; pending?: boolean } = {},
): Promise<Db> {
  const { db, close } = await tempStore();
  closers.push(close);
  const createdAt = options.createdAt ?? START;
  for (const statement of [
    `INSERT INTO workspace (id, linear_organization_id, name, created_at)
     VALUES ('ws-1', 'org-1', 'One', 1), ('ws-2', 'org-2', 'Two', 1)`,
    `INSERT INTO linear_session (session_id, issue_id, organization_id, created_at)
     VALUES ('session-1', 'issue-1', 'org-1', ${createdAt})`,
    `INSERT INTO work_item (id, delegation_id, linear_issue_id, linear_identifier, session_key,
       title, state, branch_name, position, created_at, version)
     VALUES ('item-1', 'd-1', 'issue-1', 'PAS-1', 'session-1', 'Fix it', 'merged', 'paws/pas-1', 0,
       ${createdAt}, 2)`,
    `INSERT INTO work_item_event (item_id, version, at, from_state, to_state, event)
     VALUES ('item-1', 1, ${START + MINUTE}, 'queued', 'running', 'work_started'),
            ('item-1', 2, ${START + 30 * MINUTE}, 'merge_queue', 'merged', 'pull_merged')`,
    `INSERT INTO item_pull_request (item_id, pull_number, pull_url, opened_at)
     VALUES ('item-1', 7, '${PULL}', ${START + 20 * MINUTE})`,
  ])
    await sqlRun(db, statement);
  const queue = (key: string, op: string, minute: number, payload: object) =>
    key === options.without
      ? null
      : enqueueOutboxOnce(db, {
          target: "linear",
          op,
          orderingKey: "session-1",
          idempotencyKey: key,
          payload: { sessionId: "session-1", ...payload },
          now: START + minute * MINUTE,
        });
  const said = (key: string, minute: number, kind: string, body: string) =>
    queue(key, "activity", minute, { itemId: "item-1", kind, body });
  await queue("status:started", "status", 1, { itemId: "item-1", stateType: "started" });
  await said("update:1", 5, "thought", "Reading the secret code.");
  await said("update:2", 6, "action", "Changing it.");
  await queue("links:1", "linear.session.links", 20, {
    addedExternalUrls: [{ label: "Pull request", url: PULL }],
  });
  await said("merged:item-1:0", 30, "response", "Merged.");
  await queue("status:completed", "status", 30, { itemId: "item-1", stateType: "completed" });
  if (!options.pending) await sqlRun(db, "UPDATE outbox SET status = 'sent', sent_at = created_at");
  return db;
}

const compare = (db: Db, now = NOW) => recordEndedLinearSends(db, { workspaceId: "ws-1", now });
const summary = (db: Db, workspaceId = "ws-1") =>
  db.run((q) => linearWatchSummarySteps(q, { workspaceId, sinceMs: 0 }));

test("the same sends on both paths match, and no text or address is stored", async () => {
  const db = await finished();
  await compare(db);
  await compare(db);
  expect(await summary(db)).toMatchObject({
    compared: 1,
    matched: 1,
    differences: [],
    kinds: { "session link": 1 },
  });
  const stored = JSON.stringify(await sqlRows(db, "SELECT * FROM linear_watch_record"));
  expect(stored).toContain("thought update:1");
  expect(stored).not.toContain("secret code");
  expect(stored).not.toContain("github.com");
  expect((await summary(db, "ws-2")).compared).toBe(0);
});

test.each([
  ["status:completed", "status", "the plugin path would set started, completed"],
  ["links:1", "pull request link", "the old path did not"],
])("a send that only the plugin makes is named: %s", async (without, kind, text) => {
  const db = await finished({ without });
  await compare(db);
  const result = await summary(db);
  expect(result).toMatchObject({ compared: 1, matched: 0, kinds: { [kind]: 1 } });
  expect(result.differences[0]!.differences.join(" ")).toContain(text);
});

test("a message the plugin would leave out is named", async () => {
  const db = await finished();
  await sqlRun(db, "DELETE FROM session_activity WHERE source_key = 'outbox:update:2'");
  await compare(db);
  const result = await summary(db);
  expect(result).toMatchObject({ matched: 0, kinds: { message: 1 } });
  expect(result.differences[0]!.differences).toContain(
    "message: the old path sent action update:2; the plugin path would not.",
  );
});

test("different text is counted and still matches", async () => {
  const db = await finished();
  await sqlRun(
    db,
    "UPDATE session_activity SET body = 'Other' WHERE source_key = 'outbox:update:2'",
  );
  await compare(db);
  expect(await summary(db)).toMatchObject({ matched: 1, kinds: { text: 1 } });
});

test("messages in another order don't match", async () => {
  const db = await finished();
  await sqlRun(
    db,
    `UPDATE session_activity SET created_at = ${START + 7 * MINUTE} WHERE source_key = 'outbox:update:1'`,
  );
  await compare(db);
  expect(await summary(db)).toMatchObject({ matched: 0, kinds: { order: 1 } });
});

test("work with posts that may be gone, or too many steps, is incomplete", async () => {
  const old = await finished({ createdAt: START - 8 * DAY });
  await compare(old);
  expect(await summary(old)).toMatchObject({ matched: 0, kinds: { incomplete: 1 } });
  const long = await finished();
  await sqlRun(
    long,
    `INSERT INTO session_activity (session_id, item_id, kind, body, source_key, created_at)
     SELECT 'session-1', 'item-1', 'thought', 'More', 'post:more:' || n, ${START}
     FROM generate_series(1, 1000) AS n`,
  );
  await compare(long);
  expect(await summary(long)).toMatchObject({ matched: 0, kinds: { incomplete: 1 } });
});

test("work waits until it has sent everything, and records go after 30 days", async () => {
  const db = await finished({ pending: true });
  await compare(db);
  expect((await summary(db)).compared).toBe(0);
  await sqlRun(db, "UPDATE outbox SET status = 'sent', sent_at = created_at");
  await compare(db);
  expect((await summary(db)).compared).toBe(1);
  await compare(db, NOW + 31 * DAY);
  expect((await summary(db)).compared).toBe(0);
});

test("a question answered in Paws is the same question and note on both paths", async () => {
  const db = await finished();
  const asked = START + 10 * MINUTE;
  await sqlRun(
    db,
    `INSERT INTO question (id, item_id, session_id, body, status, answer, answered_by, created_at, answered_at)
     VALUES ('q-1', 'item-1', 'session-1', 'Pick one.', 'answered', 'This', 'user-1', ${asked}, ${asked + MINUTE})`,
  );
  for (const [key, op, body, at] of [
    ["question:q-1", "elicitation", "Pick one.", asked],
    ["paws-answer:q-1", "activity", "Answered in Paws by Ada: This", asked + MINUTE],
  ] as const)
    await enqueueOutboxOnce(db, {
      target: "linear",
      op,
      orderingKey: "session-1",
      idempotencyKey: key,
      payload: { sessionId: "session-1", itemId: "item-1", kind: "response", body },
      now: at,
    });
  await sqlRun(db, "UPDATE outbox SET status = 'sent', sent_at = created_at");
  // They were asked before the merge, so they come before it in the queue too.
  await sqlRun(db, `UPDATE outbox SET id = id + 1000 WHERE created_at > ${asked + MINUTE}`);
  await compare(db);
  // The recorded note names no person, so only its text differs.
  expect(await summary(db)).toMatchObject({ matched: 1, kinds: { text: 1 } });
});
