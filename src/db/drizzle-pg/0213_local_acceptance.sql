CREATE TABLE "local_acceptance" (
	"item_id" text PRIMARY KEY NOT NULL,
	"repository_id" text NOT NULL,
	"branch" text NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text NOT NULL,
	"accepted_by" text NOT NULL,
	"requested_at" bigint NOT NULL,
	"accepted_at" bigint
);
--> statement-breakpoint
ALTER TABLE "local_acceptance" ADD CONSTRAINT "local_acceptance_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_acceptance" ADD CONSTRAINT "local_acceptance_repository_id_local_repository_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."local_repository"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_acceptance" ADD CONSTRAINT "local_acceptance_accepted_by_workspace_user_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;