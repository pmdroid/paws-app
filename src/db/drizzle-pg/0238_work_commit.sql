CREATE TABLE "work_commit" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"sha" text NOT NULL,
	"item_id" text NOT NULL,
	"kind" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "work_commit_workspace_id_repository_sha_item_id_pk" PRIMARY KEY("workspace_id","repository","sha","item_id"),
	CONSTRAINT "work_commit_kind" CHECK (kind in ('candidate', 'merged'))
);
--> statement-breakpoint
ALTER TABLE "work_commit" ADD CONSTRAINT "work_commit_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;