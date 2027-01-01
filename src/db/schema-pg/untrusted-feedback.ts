import { UNTRUSTED_FEEDBACK_KINDS } from "../../core";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { workItem } from "./items";

export const untrustedPullFeedback = pgTable(
  "untrusted_pull_feedback",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    repository: text().notNull(),
    pullNumber: bigint("pull_number", { mode: "number" }).notNull(),
    kind: text({ enum: UNTRUSTED_FEEDBACK_KINDS }).notNull(),
    githubId: bigint("github_id", { mode: "number" }).notNull(),
    authorLogin: text("author_login"),
    authorGithubId: bigint("author_github_id", { mode: "number" }),
    linked: boolean().notNull(),
    permission: text(),
    url: text(),
    body: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    noticeClaimedAt: bigint("notice_claimed_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("untrusted_pull_feedback_item_kind_github_id").on(
      table.itemId,
      table.kind,
      table.githubId,
    ),
    index("untrusted_pull_feedback_item_author").on(
      table.itemId,
      table.authorLogin,
      table.createdAt,
    ),
    check(
      "untrusted_pull_feedback_kind",
      sql`kind IN ('review','review_comment','issue_comment','review_reply')`,
    ),
  ],
);
