ALTER TABLE "slack_thread_note" ALTER COLUMN "author_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_thread_note" ADD COLUMN "author_slack_user_id" text;--> statement-breakpoint
ALTER TABLE "slack_thread_note" ADD COLUMN "delivered_at" bigint;