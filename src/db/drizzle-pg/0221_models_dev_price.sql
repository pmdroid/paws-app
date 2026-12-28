CREATE TABLE "models_dev_price" (
	"agent" text NOT NULL,
	"model" text NOT NULL,
	"input_micros" bigint NOT NULL,
	"cached_read_micros" bigint NOT NULL,
	"cached_write_micros" bigint,
	"output_micros" bigint NOT NULL,
	"fetched_at" bigint NOT NULL,
	CONSTRAINT "models_dev_price_agent_model_pk" PRIMARY KEY("agent","model")
);
