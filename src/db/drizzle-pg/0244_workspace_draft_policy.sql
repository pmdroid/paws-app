ALTER TABLE "workspace_member" DROP CONSTRAINT "workspace_member_ready_mode";--> statement-breakpoint
ALTER TABLE "workspace_member" DROP CONSTRAINT "workspace_member_quiet_minutes";--> statement-breakpoint
ALTER TABLE "workspace_member" DROP COLUMN "pull_request_ready";--> statement-breakpoint
ALTER TABLE "workspace_member" DROP COLUMN "pull_request_quiet_minutes";