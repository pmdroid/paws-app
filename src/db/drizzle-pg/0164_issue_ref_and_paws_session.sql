ALTER TABLE "work_item" ALTER COLUMN "linear_issue_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item" ALTER COLUMN "linear_identifier" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "issue_provider" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "issue_external_id" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "issue_key" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "issue_url" text;--> statement-breakpoint
-- Existing items keep the session their questions, jobs and conversations already use, so open
-- questions and in-flight runs resolve unchanged: the Linear session id, or the item id before a
-- Linear session was bound.
UPDATE "work_item" SET "session_id" = COALESCE("session_key", "id");--> statement-breakpoint
UPDATE "work_item"
  SET "issue_provider" = 'linear',
      "issue_external_id" = "linear_issue_id",
      "issue_key" = "linear_identifier"
  WHERE "linear_issue_id" IS NOT NULL AND "linear_identifier" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item" ALTER COLUMN "session_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_active_issue_ref" ON "work_item" USING btree ("issue_provider","issue_external_id") WHERE issue_external_id IS NOT NULL AND state NOT IN ('completed','merged','cancelled');--> statement-breakpoint
CREATE INDEX "work_item_session" ON "work_item" USING btree ("session_id");--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_issue_ref" CHECK ((issue_provider IS NULL) = (issue_external_id IS NULL) AND (issue_provider IS NULL) = (issue_key IS NULL));
