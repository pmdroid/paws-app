CREATE TABLE "inference_model" (
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"label" text NOT NULL,
	"context_tokens" bigint,
	"tools" boolean NOT NULL,
	"protocols" text[] NOT NULL,
	"input_micros" bigint,
	"cached_read_micros" bigint,
	"cached_write_micros" bigint,
	"output_micros" bigint,
	"listed" boolean NOT NULL,
	"fetched_at" bigint NOT NULL,
	CONSTRAINT "inference_model_provider_model_pk" PRIMARY KEY("provider","model")
);
--> statement-breakpoint
ALTER TABLE "agent_usage" ADD COLUMN "provider" text;