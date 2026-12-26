CREATE TABLE "workspace_admin_link" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_admin_link" ADD CONSTRAINT "workspace_admin_link_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_admin_link" ADD CONSTRAINT "workspace_admin_link_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;