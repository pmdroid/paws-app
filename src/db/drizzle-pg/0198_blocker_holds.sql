ALTER TABLE "work_dependency" ADD COLUMN "hold" text;--> statement-breakpoint
ALTER TABLE "work_dependency" ADD COLUMN "hold_met" text;--> statement-breakpoint
ALTER TABLE "work_dependency" ADD CONSTRAINT "work_dependency_hold" CHECK ((hold IS NULL OR hold IN ('runner_release', 'deploy')) AND (hold_met IS NULL OR hold IS NOT NULL));