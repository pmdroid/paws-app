CREATE TABLE "mcp_file_write" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"item_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"action" text NOT NULL,
	"status" text NOT NULL,
	"file_id" text,
	"filename" text,
	"media_type" text,
	"size_bytes" bigint,
	"content_base64" text,
	"created_at" bigint NOT NULL,
	"resolved_at" bigint,
	"resolved_by" text,
	CONSTRAINT "mcp_file_write_action" CHECK (action IN ('add','delete')),
	CONSTRAINT "mcp_file_write_status" CHECK (status IN ('requested','applied','refused'))
);
--> statement-breakpoint
ALTER TABLE "work_item_file" DROP CONSTRAINT "work_item_file_source";--> statement-breakpoint
ALTER TABLE "work_item_file" ADD COLUMN "grant_id" text;--> statement-breakpoint
ALTER TABLE "mcp_file_write" ADD CONSTRAINT "mcp_file_write_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_file_write" ADD CONSTRAINT "mcp_file_write_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_file_write" ADD CONSTRAINT "mcp_file_write_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_file_write" ADD CONSTRAINT "mcp_file_write_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_file_write" ADD CONSTRAINT "mcp_file_write_resolved_by_workspace_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_file_write_key" ON "mcp_file_write" USING btree ("grant_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "mcp_file_write_item" ON "mcp_file_write" USING btree ("item_id","status");--> statement-breakpoint
ALTER TABLE "work_item_file" ADD CONSTRAINT "work_item_file_mcp_grant" CHECK ((source = 'mcp') = (grant_id IS NOT NULL));--> statement-breakpoint
ALTER TABLE "work_item_file" ADD CONSTRAINT "work_item_file_source" CHECK (source IN ('person', 'agent', 'source', 'mcp'));