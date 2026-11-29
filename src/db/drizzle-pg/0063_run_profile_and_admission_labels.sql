CREATE TABLE "admission_label" (
	"item_id" text PRIMARY KEY NOT NULL,
	"version" bigint NOT NULL,
	"labels" jsonb
);
--> statement-breakpoint
CREATE TABLE "run_profile" (
	"run_id" text PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admission_label" ADD CONSTRAINT "admission_label_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_profile" ADD CONSTRAINT "run_profile_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;