CREATE TABLE "workflow_file" (
	"workspace_id" text NOT NULL,
	"workflow" text NOT NULL,
	"team" text,
	"path" text NOT NULL,
	"object" text NOT NULL,
	"text" text NOT NULL,
	"definition" jsonb,
	"good_object" text,
	"commit" text,
	"problem" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "workflow_file_workspace_id_workflow_pk" PRIMARY KEY("workspace_id","workflow")
);
--> statement-breakpoint
CREATE TABLE "workflow_run" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"workflow" text NOT NULL,
	"team" text,
	"subject" text NOT NULL,
	"version" integer NOT NULL,
	"trigger" text NOT NULL,
	"definition" jsonb NOT NULL,
	"commit" text,
	"input" jsonb NOT NULL,
	"content" text NOT NULL,
	"item_id" text,
	"why" text,
	"closed" text,
	"state" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"ended_at" bigint
);
--> statement-breakpoint
CREATE TABLE "workflow_source" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"repository" text NOT NULL,
	"commit" text,
	"read_at" bigint,
	"problem" text
);
--> statement-breakpoint
CREATE TABLE "workflow_step" (
	"run_id" text NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"execution_id" text,
	"gives" jsonb,
	"choice" text,
	"reason" text,
	"hint" text,
	"by" text,
	CONSTRAINT "workflow_step_run_id_name_pk" PRIMARY KEY("run_id","name")
);
--> statement-breakpoint
CREATE TABLE "workflow_team" (
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"people" jsonb NOT NULL,
	"repositories" jsonb NOT NULL,
	CONSTRAINT "workflow_team_workspace_id_name_pk" PRIMARY KEY("workspace_id","name")
);
--> statement-breakpoint
ALTER TABLE "workflow_file" ADD CONSTRAINT "workflow_file_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_source" ADD CONSTRAINT "workflow_source_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD CONSTRAINT "workflow_step_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD CONSTRAINT "workflow_step_run_id_workflow_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_team" ADD CONSTRAINT "workflow_team_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_version" ON "workflow_run" USING btree ("workspace_id","workflow","subject","version");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_open_item" ON "workflow_run" USING btree ("item_id") WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX "workflow_run_newest" ON "workflow_run" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_step_execution" ON "workflow_step" USING btree ("execution_id");