CREATE TABLE "local_repository" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"path" text NOT NULL,
	"branch" text NOT NULL,
	"registered_at" bigint NOT NULL,
	"removed_at" bigint,
	CONSTRAINT "local_repository_id" CHECK (id ~ '^local:[0-9A-HJKMNP-TV-Z]{26}$')
);
--> statement-breakpoint
ALTER TABLE "local_repository" ADD CONSTRAINT "local_repository_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "local_repository_path" ON "local_repository" USING btree ("path") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "local_repository_name" ON "local_repository" USING btree ("workspace_id",lower(name)) WHERE removed_at IS NULL;