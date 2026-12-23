CREATE TABLE "work_schedule" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"source_item_id" text NOT NULL,
	"title" text NOT NULL,
	"brief" text NOT NULL,
	"acceptance_criteria" text,
	"repository" text,
	"mode" text NOT NULL,
	"frequency" text NOT NULL,
	"local_time" text NOT NULL,
	"time_zone" text NOT NULL,
	"weekday" integer NOT NULL,
	"state" text NOT NULL,
	"next_occurrence" bigint,
	"failure_reason" text,
	CONSTRAINT "work_schedule_frequency" CHECK (frequency IN ('daily', 'weekly')),
	CONSTRAINT "work_schedule_state" CHECK (state IN ('active', 'paused', 'ended'))
);
--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedule" ADD CONSTRAINT "work_schedule_source_item_id_work_item_id_fk" FOREIGN KEY ("source_item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_schedule_owner" ON "work_schedule" USING btree ("workspace_id","user_id");