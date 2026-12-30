import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, real, text, unique } from "drizzle-orm/pg-core";
import { jsonb, tsvector } from "./types";
import { workItem } from "./items";

const scope = () => ({
  workspaceId: text("workspace_id").notNull(),
  repository: text().notNull(),
  at: bigint({ mode: "number" }).notNull(),
});

export const sessionIndex = pgTable(
  "session_index",
  {
    ...scope(),
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    state: text({ enum: ["waiting", "done", "failed", "hidden"] }).notNull(),
    revision: bigint({ mode: "number" }).notNull(),
    rulesVersion: integer("rules_version").notNull(),
    leftOut: integer("left_out").default(0).notNull(),
    byUserId: text("by_user_id"),
  },
  (t) => [
    index("session_index_pending").on(t.state, t.at, t.itemId),
    index("session_index_repo").on(t.repository, t.workspaceId),
    check("session_index_state", sql`state in ('waiting','done','failed','hidden')`),
  ],
);

export const sessionPassage = pgTable(
  "session_passage",
  {
    ...scope(),
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    seq: integer().notNull(),
    kind: text({ enum: ["agent", "person", "plan", "change"] }).notNull(),
    body: text().notNull(),
    embedding: real().array(),
    embeddingProfile: text("embedding_profile"),
    embedAfter: bigint("embed_after", { mode: "number" }).default(0).notNull(),
    paths: jsonb().$type<string[]>().notNull(),
    // Why: BM25 needs the total word count, including repeats. length(tsvector) counts distinct words.
    wordCount: integer("word_count").generatedAlwaysAs(
      sql`cardinality(array_remove(regexp_split_to_array(body, '[[:punct:][:space:]]+'), ''))`,
    ),
    search: tsvector().generatedAlwaysAs(
      sql`to_tsvector('simple', regexp_replace(body, '[[:punct:]]+', ' ', 'g'))`,
    ),
  },
  (t) => [
    unique("session_passage_seq").on(t.itemId, t.seq),
    index("session_passage_repo").on(t.workspaceId, t.repository, t.at),
    index("session_passage_search").using("gin", t.search),
    check("session_passage_kind", sql`kind in ('person','agent','plan','change')`),
  ],
);
