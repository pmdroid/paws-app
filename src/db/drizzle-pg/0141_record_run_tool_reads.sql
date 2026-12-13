CREATE TABLE "run_tool_read" (
	"item_id" text NOT NULL,
	"run_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"member_id" text NOT NULL,
	"destination" text NOT NULL,
	"grant_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"operation" text NOT NULL,
	"resource" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "run_tool_read_item_id_run_id_grant_id_operation_resource_pk" PRIMARY KEY("item_id","run_id","grant_id","operation","resource"),
	CONSTRAINT "run_tool_read_destination" CHECK (destination IN ('planning', 'code'))
);
--> statement-breakpoint
ALTER TABLE "run_tool_read" ADD CONSTRAINT "run_tool_read_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;