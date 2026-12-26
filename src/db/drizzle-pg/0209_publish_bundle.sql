ALTER TABLE "run_bundle" DROP CONSTRAINT "run_bundle_check_1";--> statement-breakpoint
ALTER TABLE "run_bundle" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "run_bundle" ALTER COLUMN "generation" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "run_bundle" ADD COLUMN "publication" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "run_bundle_rebase_key" ON "run_bundle" USING btree ("command_id","sequence") WHERE kind = 'rebase';--> statement-breakpoint
ALTER TABLE "run_bundle" ADD CONSTRAINT "run_bundle_check_3" CHECK ((kind = 'rebase') = (run_id IS NULL) AND (kind = 'rebase') = (generation IS NULL));--> statement-breakpoint
ALTER TABLE "run_bundle" ADD CONSTRAINT "run_bundle_check_1" CHECK (kind IN ('candidate','checkpoint','failed_run','rebase'));