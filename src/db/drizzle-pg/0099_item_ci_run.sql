CREATE TABLE "item_ci_run" (
	"item_id" text NOT NULL,
	"head" text NOT NULL,
	"kind" text NOT NULL,
	"run_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"conclusion" text,
	"updated_at" text NOT NULL,
	"completed_at" text,
	"url" text NOT NULL,
	"failed_jobs" jsonb NOT NULL,
	CONSTRAINT "item_ci_run_item_id_head_kind_pk" PRIMARY KEY("item_id","head","kind")
);
--> statement-breakpoint
ALTER TABLE "item_ci_run" ADD CONSTRAINT "item_ci_run_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;