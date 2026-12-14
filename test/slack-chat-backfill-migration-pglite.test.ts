import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  slackHistorySteps,
  type Db,
} from "../src/db";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const TAG = "0144_backfill_slack_channel_chat";

async function migratedBefore(dir: string) {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === TAG),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  return { store: postgresDb(pg), close: () => client.close() };
}

const setting = (store: Db, key: string, value: string) =>
  sqlRun(store, "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, 1)", [key, value]);

async function conversation(store: Db, id: string, workspaceId: string, channelId: string) {
  await sqlRun(
    store,
    `INSERT INTO slack_conversation (id, workspace_id, team_id, install_generation, channel_id,
       thread_ts, started_by_slack_user_id, started_event_id, reply_channel_id, reply_thread_ts,
       created_at, updated_at)
     VALUES (?, ?, 'T1', 1, ?, '1700000000.000100', 'U1', 'Ev1', ?, '1700000000.000100', 1, 1)`,
    [id, workspaceId, channelId, channelId],
  );
}

type Post = {
  workspaceId?: string;
  channelId?: string;
  kind?: string;
  status?: string;
  revision?: number;
  mentionTs: string;
  user?: string;
  threadTs?: string;
};

let outboxRow = 0;
async function post(store: Db, input: Post) {
  const { workspaceId = "W1", channelId = "C1", kind = "chat", status = "sent" } = input;
  const place = {
    workspaceId,
    teamId: "T1",
    channelId,
    threadTs: input.threadTs ?? "1700000000.000100",
    slackUserId: input.user ?? "U1",
    generation: 1,
  };
  const actor = { ...place, kind: "slack_channel", policyRevision: input.revision ?? 2 };
  delete (actor as Partial<typeof actor>).threadTs;
  const payload = {
    ...place,
    kind,
    ...(kind === "chat" ? { actor, rollout: 1 } : { userId: "member-1" }),
    mentionTs: input.mentionTs,
    question: `question ${input.mentionTs}`,
    text: `<@${place.slackUserId}> answer ${input.mentionTs}`,
  };
  outboxRow += 1;
  const sent = status === "sent";
  await sqlRun(
    store,
    `INSERT INTO outbox (target, op, idempotency_key, payload, status, external_id, created_at, sent_at)
     VALUES ('slack', 'chat.postMessage', ?, ?::jsonb, ?, ?, ?, ?)`,
    [
      `slack:${kind}:T1:${channelId}:${input.mentionTs}:${outboxRow}`,
      JSON.stringify(payload),
      status,
      sent ? input.mentionTs.replace(/\.(\d)/, ".9") : null,
      outboxRow * 10,
      sent ? outboxRow * 10 + 5 : null,
    ],
  );
}

test("migrating copies sent channel-chat answers for the approved binding into slack_message", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir);
  const binding = { teamId: "T1", channelId: "C1", generation: 1, revision: 2 };
  await setting(old.store, "slack.channel:W1", JSON.stringify(binding));
  await setting(old.store, "slack.channel:W2", "{not json");
  await setting(old.store, "slack.channel:W3", JSON.stringify({ revision: 4 }));
  await conversation(old.store, "conv-1", "W1", "C1");
  await conversation(old.store, "conv-dm", "W1", "D1");
  await conversation(old.store, "conv-2", "W2", "C1");
  await conversation(old.store, "conv-3", "W3", "C1");
  await post(old.store, { mentionTs: "1700000002.000100", user: "U2" });
  await post(old.store, { mentionTs: "1700000001.000100" });
  await post(old.store, { mentionTs: "1700000003.000100", status: "pending" });
  await post(old.store, { mentionTs: "1700000004.000100", status: "dropped" });
  await post(old.store, { mentionTs: "1700000005.000100", kind: "reply" });
  await post(old.store, { mentionTs: "1700000006.000100", kind: "notice" });
  await post(old.store, { mentionTs: "1700000007.000100", channelId: "D1" });
  await post(old.store, { mentionTs: "1700000008.000100", revision: 1 });
  await post(old.store, { mentionTs: "1700000009.000100", workspaceId: "W2" });
  await post(old.store, { mentionTs: "1700000010.000100", workspaceId: "W3", revision: 4 });
  // Threads with no conversation row: the bound channel gets one, a DM never does.
  const legacy = "1700000020.000100";
  await post(old.store, { mentionTs: "1700000021.000100", threadTs: legacy, user: "U3" });
  await post(old.store, { mentionTs: "1700000022.000100", channelId: "D2", threadTs: legacy });
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    const stored = await sqlRows<{ conversation_id: string; request_id: string }>(
      migrated.store,
      "SELECT DISTINCT conversation_id, request_id FROM slack_message ORDER BY request_id",
    );
    const started = await sqlRows<
      Record<"id" | "channel_id" | "thread_ts" | "started_by_slack_user_id", string>
    >(
      migrated.store,
      "SELECT id, channel_id, thread_ts, started_by_slack_user_id FROM slack_conversation WHERE id LIKE 'slack-backfill-%'",
    );
    expect(started).toEqual([
      {
        id: expect.stringMatching(/^slack-backfill-conversation-\d+$/),
        channel_id: "C1",
        thread_ts: legacy,
        started_by_slack_user_id: "U3",
      },
    ]);
    const legacyId = started[0]!.id;
    expect(stored).toEqual([
      { conversation_id: "conv-1", request_id: "slack-chat-T1-C1-1700000001-000100" },
      { conversation_id: "conv-1", request_id: "slack-chat-T1-C1-1700000002-000100" },
      { conversation_id: legacyId, request_id: "slack-chat-T1-C1-1700000021-000100" },
    ]);
    const legacyHistory = await migrated.store.run((q) => slackHistorySteps(q, legacyId, 1));
    expect(legacyHistory.filter((row) => row.kind === "answer").map(({ text }) => text)).toEqual([
      "<@U3> answer 1700000021.000100",
    ]);
    const tables = await sqlRows(
      migrated.store,
      "SELECT relname FROM pg_class WHERE relname LIKE 'slack_backfill_%'",
    );
    expect(tables).toEqual([]);
    const history = await migrated.store.run((q) => slackHistorySteps(q, "conv-1", 1));
    expect(
      history
        .filter((row) => row.kind === "question")
        .map(({ slackUserId, ts, text, state }) => ({
          slackUserId,
          ts,
          text,
          state,
        })),
    ).toEqual([
      {
        slackUserId: "U1",
        ts: "1700000001.000100",
        text: "question 1700000001.000100",
        state: "answered",
      },
      {
        slackUserId: "U2",
        ts: "1700000002.000100",
        text: "question 1700000002.000100",
        state: "answered",
      },
    ]);
    expect(
      history
        .filter((row) => row.kind === "answer")
        .map(({ replyTo, ts, text }) => ({ replyTo, ts, text })),
    ).toEqual([
      {
        replyTo: history.filter((row) => row.kind === "question")[0]!.id,
        ts: "1700000001.900100",
        text: "<@U1> answer 1700000001.000100",
      },
      {
        replyTo: history.filter((row) => row.kind === "question")[1]!.id,
        ts: "1700000002.900100",
        text: "<@U2> answer 1700000002.000100",
      },
    ]);
    const seqs = await sqlRows<{ max: number }>(
      migrated.store,
      "SELECT max(seq)::int AS max FROM slack_message",
    );
    expect(seqs).toEqual([{ max: 0 }]);
  } finally {
    await migrated.close();
  }
});
