CREATE TABLE "model_call" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"command_id" text NOT NULL,
	"run_id" text,
	"generation" bigint,
	"agent" text NOT NULL,
	"account_id" text NOT NULL,
	"key_revision" bigint NOT NULL,
	"provider" text NOT NULL,
	"path" text NOT NULL,
	"model" text,
	"state" text DEFAULT 'open' NOT NULL,
	"http_status" integer,
	"server_id" text NOT NULL,
	"started_at" bigint NOT NULL,
	"seen_at" bigint NOT NULL,
	"ended_at" bigint,
	CONSTRAINT "model_call_state" CHECK (state IN ('open','done','failed','cut','unknown','refused')),
	CONSTRAINT "model_call_ended" CHECK ((state = 'open') = (ended_at IS NULL)),
	CONSTRAINT "model_call_run" CHECK ((run_id IS NULL) = (generation IS NULL))
);
--> statement-breakpoint
ALTER TABLE "runner_command_account" ADD COLUMN "key_revision" bigint;--> statement-breakpoint
ALTER TABLE "model_call" ADD CONSTRAINT "model_call_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_call_open" ON "model_call" USING btree ("seen_at") WHERE state = 'open';--> statement-breakpoint
CREATE INDEX "model_call_started" ON "model_call" USING btree ("started_at");