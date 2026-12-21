CREATE TABLE "work_mcp_origin" (
	"item_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"request_digest" text NOT NULL,
	"created_at" bigint NOT NULL,
	"start_requested_at" bigint,
	"start_requested_grant_id" text,
	CONSTRAINT "work_mcp_origin_start_request" CHECK ((start_requested_at IS NULL) = (start_requested_grant_id IS NULL))
);
--> statement-breakpoint
ALTER TABLE "work_mcp_origin" ADD CONSTRAINT "work_mcp_origin_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_mcp_origin" ADD CONSTRAINT "work_mcp_origin_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_mcp_origin" ADD CONSTRAINT "work_mcp_origin_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_mcp_origin" ADD CONSTRAINT "work_mcp_origin_start_requested_grant_id_mcp_grant_id_fk" FOREIGN KEY ("start_requested_grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_mcp_origin_grant" ON "work_mcp_origin" USING btree ("grant_id");