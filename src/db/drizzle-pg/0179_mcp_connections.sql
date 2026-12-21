CREATE TABLE "mcp_auth_code" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"resource" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"used_at" bigint
);
--> statement-breakpoint
CREATE TABLE "mcp_client" (
	"workspace_id" text NOT NULL,
	"client_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	"metadata_fetched_at" bigint,
	CONSTRAINT "mcp_client_workspace_id_client_id_pk" PRIMARY KEY("workspace_id","client_id"),
	CONSTRAINT "mcp_client_kind" CHECK (kind IN ('cimd','registered'))
);
--> statement-breakpoint
CREATE TABLE "mcp_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"label" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"repositories" jsonb,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint,
	"revoked_reason" text,
	"last_used_at" bigint
);
--> statement-breakpoint
CREATE TABLE "mcp_token" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"revoked_at" bigint,
	"rotated_at" bigint,
	CONSTRAINT "mcp_token_kind" CHECK (kind IN ('access','refresh')),
	CONSTRAINT "mcp_token_rotated" CHECK (rotated_at IS NULL OR kind = 'refresh')
);
--> statement-breakpoint
ALTER TABLE "mcp_auth_code" ADD CONSTRAINT "mcp_auth_code_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_client" ADD CONSTRAINT "mcp_client_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_grant" ADD CONSTRAINT "mcp_grant_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_grant" ADD CONSTRAINT "mcp_grant_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_grant" ADD CONSTRAINT "mcp_grant_client_fk" FOREIGN KEY ("workspace_id","client_id") REFERENCES "public"."mcp_client"("workspace_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_token" ADD CONSTRAINT "mcp_token_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_auth_code_grant" ON "mcp_auth_code" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "mcp_grant_member" ON "mcp_grant" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "mcp_token_grant" ON "mcp_token" USING btree ("grant_id");