CREATE TABLE "run_bundle" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"run_id" text NOT NULL,
	"item_id" text NOT NULL,
	"command_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"kind" text NOT NULL,
	"sequence" bigint NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"reserved_at" bigint NOT NULL,
	"sha256" text,
	"base_sha" text,
	"candidate_sha" text,
	"expected_head" text,
	"outcome" jsonb,
	"created_at" bigint NOT NULL,
	"ready_at" bigint,
	CONSTRAINT "run_bundle_check_1" CHECK (kind IN ('candidate','checkpoint')),
	CONSTRAINT "run_bundle_check_2" CHECK (status IN ('uploading','ready','discarded'))
);
--> statement-breakpoint
ALTER TABLE "run_bundle" ADD CONSTRAINT "run_bundle_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_bundle" ADD CONSTRAINT "run_bundle_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_bundle" ADD CONSTRAINT "run_bundle_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_bundle_address_key" ON "run_bundle" USING btree ("run_id","generation","kind","sequence");--> statement-breakpoint
CREATE INDEX "run_bundle_item_id_idx" ON "run_bundle" USING btree ("item_id","kind");--> statement-breakpoint
CREATE INDEX "run_bundle_status_idx" ON "run_bundle" USING btree ("status");