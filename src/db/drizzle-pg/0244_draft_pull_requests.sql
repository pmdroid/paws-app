ALTER TABLE "item_pull_request" ADD COLUMN "draft" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "item_pull_request" ADD COLUMN "ready_marked_at" bigint;