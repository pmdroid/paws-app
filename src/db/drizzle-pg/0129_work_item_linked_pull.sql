CREATE TABLE "work_item_linked_pull" (
	"item_id" text PRIMARY KEY NOT NULL,
	"owner" text,
	"repo" text,
	"number" integer,
	"head_branch" text,
	"head_sha" text,
	"question_id" text,
	"candidates" jsonb
);
--> statement-breakpoint
ALTER TABLE "work_item_linked_pull" ADD CONSTRAINT "work_item_linked_pull_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_linked_pull" ADD CONSTRAINT "work_item_linked_pull_question_id_question_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."question"("id") ON DELETE no action ON UPDATE no action;