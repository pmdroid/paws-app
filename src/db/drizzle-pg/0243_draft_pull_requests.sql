ALTER TABLE "item_pull_request" ADD COLUMN "draft" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "item_pull_request" ADD COLUMN "ready_marked_at" bigint;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "pull_request_ready" text DEFAULT 'green_and_quiet' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "pull_request_quiet_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_member" ADD COLUMN "pull_request_ready" text;--> statement-breakpoint
ALTER TABLE "workspace_member" ADD COLUMN "pull_request_quiet_minutes" integer;--> statement-breakpoint
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_ready_mode" CHECK (pull_request_ready IN ('green_and_quiet','checks_passed','never'));--> statement-breakpoint
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_quiet_minutes" CHECK (pull_request_quiet_minutes BETWEEN 1 AND 120);--> statement-breakpoint
ALTER TABLE "workspace_member" ADD CONSTRAINT "workspace_member_ready_mode" CHECK (pull_request_ready IN ('green_and_quiet','checks_passed','never'));--> statement-breakpoint
ALTER TABLE "workspace_member" ADD CONSTRAINT "workspace_member_quiet_minutes" CHECK (pull_request_quiet_minutes BETWEEN 1 AND 120);