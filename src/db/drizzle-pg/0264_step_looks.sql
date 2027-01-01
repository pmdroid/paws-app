ALTER TABLE "execution" ADD COLUMN "ends_by" bigint;--> statement-breakpoint
ALTER TABLE "execution" ADD COLUMN "looks_at" bigint;--> statement-breakpoint
ALTER TABLE "execution" ADD COLUMN "setup_since" bigint;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD COLUMN "setup_since" bigint;--> statement-breakpoint
CREATE INDEX "workflow_step_ready" ON "workflow_step" USING btree ("run_id") WHERE state = 'ready';