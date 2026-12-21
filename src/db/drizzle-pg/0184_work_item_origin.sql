CREATE TABLE "work_item_origin" (
	"item_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"via" text NOT NULL,
	"grant_id" text,
	"client_name" text NOT NULL,
	"proposed_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	"start_requested_at" bigint,
	CONSTRAINT "work_item_origin_via" CHECK (via IN ('mcp'))
);
--> statement-breakpoint
ALTER TABLE "work_item_origin" ADD CONSTRAINT "work_item_origin_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_origin" ADD CONSTRAINT "work_item_origin_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_origin" ADD CONSTRAINT "work_item_origin_grant_id_mcp_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_grant"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_origin" ADD CONSTRAINT "work_item_origin_proposed_by_workspace_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;