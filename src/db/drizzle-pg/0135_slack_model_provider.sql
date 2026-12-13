CREATE TABLE "slack_model_key" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"revision" bigint NOT NULL,
	"ciphertext" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slack_model_setting" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"agent" text DEFAULT 'runner' NOT NULL,
	"provider" text,
	"model" text,
	"timeout_ms" integer NOT NULL,
	"max_steps" integer NOT NULL,
	"max_input_tokens" integer NOT NULL,
	"max_output_tokens" integer NOT NULL,
	"requests_per_hour" integer NOT NULL,
	"tokens_per_day" integer NOT NULL,
	"privacy_acknowledged" boolean DEFAULT false NOT NULL,
	"zero_data_retention" boolean DEFAULT false NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"key_revision" bigint DEFAULT 0 NOT NULL,
	"checked_revision" bigint,
	"checked_provider" text,
	"checked_model" text,
	"checked_key_revision" bigint,
	"checked_policy" text,
	"checked_at" bigint,
	"check_failure" text,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "slack_model_setting_agent" CHECK (agent IN ('runner','api')),
	CONSTRAINT "slack_model_setting_provider" CHECK (provider IS NULL OR provider IN ('anthropic','openai','openrouter'))
);
--> statement-breakpoint
ALTER TABLE "slack_model_key" ADD CONSTRAINT "slack_model_key_workspace_id_slack_model_setting_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."slack_model_setting"("workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_model_setting" ADD CONSTRAINT "slack_model_setting_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;