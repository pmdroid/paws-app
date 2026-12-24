ALTER TABLE "outbox" DROP CONSTRAINT "outbox_check_1";--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "issue_instance" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_check_1" CHECK (target IN ('linear', 'slack', 'github', 'webhook', 'issue_source'));