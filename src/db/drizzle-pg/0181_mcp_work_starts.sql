CREATE TABLE "mcp_start_request" (
	"item_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"version" bigint NOT NULL,
	"requested_at" bigint NOT NULL,
	"resolved_at" bigint,
	"resolution" text,
	"resolved_by" text,
	CONSTRAINT "mcp_start_request_resolution" CHECK (resolution IS NULL OR resolution IN ('approved','refused','dismissed','revoked','changed','started')),
	CONSTRAINT "mcp_start_request_resolved" CHECK ((resolved_at IS NULL) = (resolution IS NULL))
);
--> statement-breakpoint
ALTER TABLE "mcp_grant" ADD COLUMN "start_repositories" jsonb;--> statement-breakpoint
ALTER TABLE "mcp_start_request" ADD CONSTRAINT "mcp_start_request_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_start_request" ADD CONSTRAINT "mcp_start_request_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_start_request" ADD CONSTRAINT "mcp_start_request_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_start_request" ADD CONSTRAINT "mcp_start_request_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_start_request" ADD CONSTRAINT "mcp_start_request_resolved_by_workspace_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_start_request_member" ON "mcp_start_request" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "mcp_start_request_grant" ON "mcp_start_request" USING btree ("grant_id");