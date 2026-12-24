CREATE TABLE "workspace_invite" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"github_login" text NOT NULL,
	"role" text NOT NULL,
	"invited_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	"accepted_at" bigint,
	"accepted_user_id" text,
	"revoked_at" bigint,
	CONSTRAINT "workspace_invite_role" CHECK (role IN ('admin','member')),
	CONSTRAINT "workspace_invite_login" CHECK (github_login = lower(github_login) AND github_login <> '')
);
--> statement-breakpoint
ALTER TABLE "workspace_member" DROP CONSTRAINT "workspace_member_check_2";--> statement-breakpoint
ALTER TABLE "workspace" ALTER COLUMN "linear_organization_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_bootstrap" ALTER COLUMN "organization_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_user" ALTER COLUMN "linear_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_oauth_request" ADD COLUMN "provider" text DEFAULT 'linear' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_user" ADD COLUMN "github_id" bigint;--> statement-breakpoint
ALTER TABLE "workspace_invite" ADD CONSTRAINT "workspace_invite_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invite" ADD CONSTRAINT "workspace_invite_invited_by_workspace_user_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invite" ADD CONSTRAINT "workspace_invite_accepted_user_id_workspace_user_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invite_open_login" ON "workspace_invite" USING btree ("workspace_id","github_login") WHERE accepted_at IS NULL AND revoked_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_user_github_id" ON "workspace_user" USING btree ("github_id");--> statement-breakpoint
ALTER TABLE "workspace_member" ADD CONSTRAINT "workspace_member_check_2" CHECK (source IN ('linear','manual','invite'));--> statement-breakpoint
ALTER TABLE "workspace_user" ADD CONSTRAINT "workspace_user_sign_in" CHECK (linear_user_id IS NOT NULL OR github_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "workspace_user" ADD CONSTRAINT "workspace_user_github_id_positive" CHECK (github_id > 0);