CREATE TABLE "slack_model_usage" (
	"request_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"workspace_id" text NOT NULL,
	"slack_user_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"response_model" text,
	"settings_revision" bigint NOT NULL,
	"sent" boolean NOT NULL,
	"status" text NOT NULL,
	"failure" text,
	"steps" integer DEFAULT 0 NOT NULL,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cached_input_tokens" bigint DEFAULT 0 NOT NULL,
	"reasoning_tokens" bigint DEFAULT 0 NOT NULL,
	"total_tokens" bigint DEFAULT 0 NOT NULL,
	"started_at" bigint NOT NULL,
	"finished_at" bigint,
	"latency_ms" integer,
	CONSTRAINT "slack_model_usage_request_id_attempt_pk" PRIMARY KEY("request_id","attempt"),
	CONSTRAINT "slack_model_usage_status" CHECK (status IN ('running','answered','failed'))
);
--> statement-breakpoint
ALTER TABLE "slack_model_usage" ADD CONSTRAINT "slack_model_usage_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "slack_model_usage_workspace" ON "slack_model_usage" USING btree ("workspace_id","started_at");