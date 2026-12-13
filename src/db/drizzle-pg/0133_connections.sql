CREATE TABLE "connection" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"identity_kind" text NOT NULL,
	"member_id" text,
	"external_installation_id" text,
	"endpoint" text NOT NULL,
	"secret_source" text NOT NULL,
	"state" text NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"failure_reason" text,
	"expires_at" bigint,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "connection_identity_kind" CHECK (identity_kind IN ('provider_key','app_installation','personal_grant')),
	CONSTRAINT "connection_member_owner" CHECK ((identity_kind = 'personal_grant') = (member_id IS NOT NULL)),
	CONSTRAINT "connection_secret_source" CHECK (secret_source IN ('sealed','linear','slack','github')),
	CONSTRAINT "connection_reference_shared" CHECK (secret_source = 'sealed' OR identity_kind = 'app_installation'),
	CONSTRAINT "connection_state" CHECK (state IN ('active','needs_secret','disconnected','revoked')),
	CONSTRAINT "connection_health" CHECK (health IN ('unknown','ok','failing')),
	CONSTRAINT "connection_failure_reason" CHECK (failure_reason IN ('unauthorized','unreachable','rate_limited','expired','refresh_failed','origin_changed','revoked'))
);
--> statement-breakpoint
CREATE TABLE "connection_secret" (
	"connection_id" text PRIMARY KEY NOT NULL,
	"origin" text NOT NULL,
	"ciphertext" text NOT NULL,
	"revision" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."workspace_member"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_secret" ADD CONSTRAINT "connection_secret_connection_id_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_live_identity" ON "connection" USING btree ("workspace_id","provider","identity_kind",coalesce("member_id", ''),coalesce("external_installation_id", '')) WHERE state IN ('active','needs_secret');