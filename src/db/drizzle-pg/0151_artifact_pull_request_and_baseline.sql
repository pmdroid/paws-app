ALTER TABLE "linear_artifact" ADD COLUMN "pull_request" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence" ADD COLUMN "baseline" boolean DEFAULT false NOT NULL;