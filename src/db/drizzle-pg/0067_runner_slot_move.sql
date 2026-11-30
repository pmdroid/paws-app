CREATE TABLE "runner_slot_move" (
	"item_id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"from_runner_id" text NOT NULL,
	"moved_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runner_slot_move" ADD CONSTRAINT "runner_slot_move_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;