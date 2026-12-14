CREATE TABLE "item_phase_observation" (
	"item_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"source" text NOT NULL,
	"code" text NOT NULL,
	"item_version" bigint NOT NULL,
	"run_id" text,
	"generation" bigint,
	"context" jsonb,
	"started_at" bigint NOT NULL,
	"last_signal_at" bigint NOT NULL,
	CONSTRAINT "item_phase_observation_item_id_operation_id_pk" PRIMARY KEY("item_id","operation_id")
);
--> statement-breakpoint
ALTER TABLE "item_phase_observation" ADD CONSTRAINT "item_phase_observation_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "item_phase_observation_source" ON "item_phase_observation" USING btree ("item_id","source");