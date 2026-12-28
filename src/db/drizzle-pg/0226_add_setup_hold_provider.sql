ALTER TABLE "runner_setup_hold" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "runner_setup_hold" ADD COLUMN "workspace_pays" boolean DEFAULT false NOT NULL;