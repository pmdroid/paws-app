CREATE TABLE "issue_vm_setup_hold" (
	"item_id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"spec" jsonb,
	"stage" text NOT NULL,
	"signature" text NOT NULL,
	"failure" text NOT NULL,
	"attempts" integer NOT NULL,
	"failed_at" bigint NOT NULL,
	"held_at" bigint
);
--> statement-breakpoint
ALTER TABLE "issue_vm_setup_hold" ADD CONSTRAINT "issue_vm_setup_hold_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;