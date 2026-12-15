CREATE TABLE "untrusted_pull_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"repository" text NOT NULL,
	"pull_number" bigint NOT NULL,
	"kind" text NOT NULL,
	"github_id" bigint NOT NULL,
	"author_login" text,
	"author_github_id" bigint,
	"linked" boolean NOT NULL,
	"permission" text,
	"url" text,
	"body" text NOT NULL,
	"created_at" bigint NOT NULL,
	"notice_claimed_at" bigint,
	CONSTRAINT "untrusted_pull_feedback_kind" CHECK (kind IN ('review','review_comment','issue_comment','review_reply'))
);
--> statement-breakpoint
ALTER TABLE "untrusted_pull_feedback" ADD CONSTRAINT "untrusted_pull_feedback_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "untrusted_pull_feedback_item_kind_github_id" ON "untrusted_pull_feedback" USING btree ("item_id","kind","github_id");--> statement-breakpoint
CREATE INDEX "untrusted_pull_feedback_item_author" ON "untrusted_pull_feedback" USING btree ("item_id","author_login","created_at");