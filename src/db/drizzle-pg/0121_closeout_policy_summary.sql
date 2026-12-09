CREATE TABLE "closeout_policy_summary" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"commit" text,
	"read_at" bigint NOT NULL,
	"summary" jsonb NOT NULL,
	CONSTRAINT "closeout_policy_summary_workspace_id_repository_pk" PRIMARY KEY("workspace_id","repository")
);
--> statement-breakpoint
ALTER TABLE "closeout_policy_summary" ADD CONSTRAINT "closeout_policy_summary_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action;