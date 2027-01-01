CREATE TABLE "plugin_helper_run" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"package" text NOT NULL,
	"plugin" text NOT NULL,
	"row_id" bigint NOT NULL,
	"revision" integer NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"tokens" integer DEFAULT 0 NOT NULL,
	"job_id" bigint,
	"created_at" bigint NOT NULL,
	"ended_at" bigint,
	CONSTRAINT "plugin_helper_run_state" CHECK (state IN ('queued','running','done','stopped'))
);
--> statement-breakpoint
ALTER TABLE "plugin_helper_run" ADD CONSTRAINT "plugin_helper_run_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plugin_helper_run_row" ON "plugin_helper_run" USING btree ("row_id","created_at");--> statement-breakpoint
CREATE INDEX "plugin_helper_run_day" ON "plugin_helper_run" USING btree ("workspace_id","package","plugin","created_at");--> statement-breakpoint
CREATE INDEX "plugin_helper_run_created" ON "plugin_helper_run" USING btree ("created_at");