CREATE TABLE "model_price" (
	"workspace_id" text NOT NULL,
	"agent" text NOT NULL,
	"model" text NOT NULL,
	"input_micros" bigint NOT NULL,
	"cached_read_micros" bigint NOT NULL,
	"cached_write_micros" bigint,
	"output_micros" bigint NOT NULL,
	CONSTRAINT "model_price_workspace_id_agent_model_pk" PRIMARY KEY("workspace_id","agent","model")
);
--> statement-breakpoint
ALTER TABLE "model_price" ADD CONSTRAINT "model_price_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;