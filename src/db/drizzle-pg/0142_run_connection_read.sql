CREATE TABLE "run_connection_read" (
	"run_id" text NOT NULL,
	"read_run_id" text NOT NULL,
	"item_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"member_id" text NOT NULL,
	"destination" text NOT NULL,
	"grant_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"operation" text NOT NULL,
	"resource" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "run_connection_read_pk" PRIMARY KEY("run_id","read_run_id","destination","grant_id","operation","resource"),
	CONSTRAINT "run_connection_read_destination" CHECK (destination IN ('planning','code'))
);
--> statement-breakpoint
ALTER TABLE "run_connection_read" ADD CONSTRAINT "run_connection_read_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_connection_read" ADD CONSTRAINT "run_connection_read_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_connection_read_item" ON "run_connection_read" USING btree ("item_id");