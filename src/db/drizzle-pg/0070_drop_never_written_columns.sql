ALTER TABLE "runner_policy" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "runner_policy" CASCADE;--> statement-breakpoint
ALTER TABLE "runner_agent_policy" DROP CONSTRAINT "runner_agent_policy_check_5";--> statement-breakpoint
ALTER TABLE "outbox" DROP CONSTRAINT "outbox_check_1";--> statement-breakpoint
ALTER TABLE "work_item" DROP COLUMN "max_turns";--> statement-breakpoint
ALTER TABLE "runner_agent_policy" DROP COLUMN "extra_usage";--> statement-breakpoint
ALTER TABLE "runner_login" DROP COLUMN "terminal";--> statement-breakpoint
ALTER TABLE "runner_login" DROP COLUMN "authorization";--> statement-breakpoint
ALTER TABLE "runner_login" DROP COLUMN "input_id";--> statement-breakpoint
ALTER TABLE "job" DROP COLUMN "lane";--> statement-breakpoint
ALTER TABLE "outbox" DROP COLUMN "critical";--> statement-breakpoint
ALTER TABLE "outbox" DROP COLUMN "ephemeral";--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_check_1" CHECK (target IN ('linear', 'slack', 'github'));