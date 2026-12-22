CREATE TABLE "work_schedule" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"source_item_id" text NOT NULL,
	"source_version" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	"frequency" text NOT NULL,
	"local_time" text NOT NULL,
	"time_zone" text NOT NULL,
	"weekday" integer NOT NULL,
	"state" text NOT NULL,
	"next_due_at" bigint,
	"failure_reason" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "work_schedule_frequency" CHECK (frequency IN ('daily', 'weekly')),
	CONSTRAINT "work_schedule_state" CHECK (state IN ('active', 'paused', 'ended')),
	CONSTRAINT "work_schedule_weekday" CHECK (weekday BETWEEN 0 AND 6),
	CONSTRAINT "work_schedule_local_time" CHECK (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "work_schedule_next_due" CHECK ((state = 'active') = (next_due_at IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_source_item_id_work_item_id_fk" FOREIGN KEY ("source_item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_schedule_owner" ON "work_schedule" USING btree ("workspace_id","user_id");