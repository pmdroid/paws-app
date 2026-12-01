DROP INDEX "runner_test_permit_holder";--> statement-breakpoint
ALTER TABLE "runner" ADD COLUMN "test_cpus" double precision;--> statement-breakpoint
ALTER TABLE "runner" ADD COLUMN "test_memory_gb" double precision;--> statement-breakpoint
ALTER TABLE "runner_test_permit" ADD COLUMN "cpus" double precision DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_test_permit" ADD COLUMN "memory_gb" double precision DEFAULT 8 NOT NULL;