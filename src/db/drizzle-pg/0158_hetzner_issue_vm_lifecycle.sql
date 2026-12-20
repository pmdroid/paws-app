CREATE TABLE "hetzner_allocation" (
	"vm_id" text PRIMARY KEY NOT NULL,
	"generation" integer NOT NULL,
	"installation_id" text NOT NULL,
	"server_type" text NOT NULL,
	"location" text NOT NULL,
	"hourly_usd_micros" bigint NOT NULL,
	"started_at" bigint NOT NULL,
	"ended_at" bigint,
	"server_id" text,
	"primary_ipv4_id" text,
	"primary_ipv6_id" text,
	"cleanup" text,
	CONSTRAINT "hetzner_allocation_rate" CHECK (hourly_usd_micros > 0),
	CONSTRAINT "hetzner_allocation_end" CHECK (ended_at IS NULL OR ended_at >= started_at),
	CONSTRAINT "hetzner_allocation_cleanup" CHECK ((ended_at IS NULL AND cleanup IS NULL) OR (ended_at IS NOT NULL AND cleanup IS NOT NULL AND cleanup IN ('deleted','not_allocated'))),
	CONSTRAINT "hetzner_allocation_inventory" CHECK ((server_id IS NULL AND primary_ipv4_id IS NULL AND primary_ipv6_id IS NULL) OR (server_id IS NOT NULL AND primary_ipv4_id IS NOT NULL AND primary_ipv6_id IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "issue_vm" DROP CONSTRAINT "issue_vm_provider";--> statement-breakpoint
ALTER TABLE "runner_enrollment" ADD COLUMN "issue_vm_generation" integer;--> statement-breakpoint
ALTER TABLE "hetzner_allocation" ADD CONSTRAINT "hetzner_allocation_vm_id_issue_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."issue_vm"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hetzner_allocation_open_installation" ON "hetzner_allocation" USING btree ("installation_id") WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX "hetzner_allocation_started" ON "hetzner_allocation" USING btree ("started_at");--> statement-breakpoint
ALTER TABLE "runner_enrollment" ADD CONSTRAINT "runner_enrollment_issue_vm_generation" CHECK (issue_vm_generation IS NULL OR (issue_vm_id IS NOT NULL AND issue_vm_generation >= 1));--> statement-breakpoint
ALTER TABLE "issue_vm" ADD CONSTRAINT "issue_vm_provider" CHECK (provider IN ('exe-dev','boat','hetzner','instabox','host'));