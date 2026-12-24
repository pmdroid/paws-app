CREATE TABLE "work_start" (
	"item_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"mode" text NOT NULL,
	"repository" text,
	"version" bigint DEFAULT 0 NOT NULL,
	"needs_approval" integer DEFAULT 0 NOT NULL,
	"proposed_by" text NOT NULL,
	"proposed_at" bigint NOT NULL,
	"approved_by" text,
	"approved_version" bigint,
	"approved_at" bigint,
	"started_by" text,
	"started_at" bigint,
	CONSTRAINT "work_start_mode" CHECK (mode IN ('code', 'answer', 'artifact', 'plan')),
	CONSTRAINT "work_start_needs_approval" CHECK (needs_approval IN (0,1)),
	CONSTRAINT "work_start_started" CHECK ((started_by IS NULL) = (started_at IS NULL))
);
--> statement-breakpoint
ALTER TABLE "work_item" DROP CONSTRAINT "work_item_check_1";--> statement-breakpoint
ALTER TABLE "work_start" ADD CONSTRAINT "work_start_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_start" ADD CONSTRAINT "work_start_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_start" ADD CONSTRAINT "work_start_proposed_by_workspace_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_start" ADD CONSTRAINT "work_start_approved_by_workspace_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_start" ADD CONSTRAINT "work_start_started_by_workspace_user_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_start_key" ON "work_start" USING btree ("workspace_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_check_1" CHECK (state IN ( 'planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled' ));