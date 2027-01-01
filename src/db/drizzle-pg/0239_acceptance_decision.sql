CREATE TABLE "acceptance_decision" (
	"item_id" text NOT NULL,
	"point_hash" text NOT NULL,
	"decision" text NOT NULL,
	"by_user_id" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "acceptance_decision_item_id_point_hash_pk" PRIMARY KEY("item_id","point_hash"),
	CONSTRAINT "acceptance_choice" CHECK (decision in ('counts_as_met','not_needed'))
);
--> statement-breakpoint
ALTER TABLE "closeout_step" ADD COLUMN "issue_match" jsonb;--> statement-breakpoint
ALTER TABLE "acceptance_decision" ADD CONSTRAINT "acceptance_decision_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_decision" ADD CONSTRAINT "acceptance_decision_by_user_id_workspace_user_id_fk" FOREIGN KEY ("by_user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;