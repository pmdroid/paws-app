ALTER TABLE "closeout_recovery" ADD COLUMN "cause" text;--> statement-breakpoint
ALTER TABLE "closeout_recovery" ADD COLUMN "cause_commit" text;--> statement-breakpoint
ALTER TABLE "closeout_recovery" ADD CONSTRAINT "closeout_recovery_cause" CHECK (cause IS NULL OR cause IN ( 'preparation_failed', 'branch_rewritten', 'no_session_model', 'host_unreachable' ));--> statement-breakpoint
ALTER TABLE "closeout_recovery" ADD CONSTRAINT "closeout_recovery_cause_commit" CHECK ((cause IS NOT DISTINCT FROM 'branch_rewritten') = (cause_commit IS NOT NULL));