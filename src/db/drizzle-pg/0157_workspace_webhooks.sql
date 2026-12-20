ALTER TABLE "outbox" DROP CONSTRAINT "outbox_check_1";--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_check_1" CHECK (target IN ('linear', 'slack', 'github', 'webhook'));