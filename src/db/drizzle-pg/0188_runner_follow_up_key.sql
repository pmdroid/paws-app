ALTER TABLE "runner_follow_up" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "runner_follow_up" ADD CONSTRAINT "runner_follow_up_key_unique" UNIQUE("run_id","generation","key");