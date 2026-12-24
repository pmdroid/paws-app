CREATE TABLE "mcp_pre_approval" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"action" text NOT NULL,
	"repository" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "mcp_pre_approval_pk" PRIMARY KEY("workspace_id","user_id","action","repository"),
	CONSTRAINT "mcp_pre_approval_action" CHECK (action IN ('pause','resume','stop')),
	CONSTRAINT "mcp_pre_approval_repository" CHECK (repository = lower(repository) AND repository ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$')
);
--> statement-breakpoint
CREATE TABLE "mcp_write_request" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"action" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"work_id" text NOT NULL,
	"work_item_id" text,
	"repository" text,
	"state" text,
	"expected_version" bigint NOT NULL,
	"run_id" text,
	"session_generation" bigint,
	"status" text NOT NULL,
	"reason" text,
	"pre_approved" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	"decided_at" bigint,
	"decided_by" text,
	CONSTRAINT "mcp_write_request_action" CHECK (action IN ('pause','resume','stop')),
	CONSTRAINT "mcp_write_request_status" CHECK (status IN ('requested','queued','applied','refused')),
	CONSTRAINT "mcp_write_request_pre_approved" CHECK (pre_approved IN (0,1))
);
--> statement-breakpoint
ALTER TABLE "mcp_pre_approval" ADD CONSTRAINT "mcp_pre_approval_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_pre_approval" ADD CONSTRAINT "mcp_pre_approval_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_write_request" ADD CONSTRAINT "mcp_write_request_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_write_request" ADD CONSTRAINT "mcp_write_request_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_write_request" ADD CONSTRAINT "mcp_write_request_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_write_request" ADD CONSTRAINT "mcp_write_request_decided_by_workspace_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_write_request_key" ON "mcp_write_request" USING btree ("grant_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "mcp_write_request_member" ON "mcp_write_request" USING btree ("workspace_id","user_id","created_at");