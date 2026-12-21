CREATE TABLE "work_item_file" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"direction" text NOT NULL,
	"source" text NOT NULL,
	"filename" text NOT NULL,
	"media_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"added_by" text,
	"run_id" text,
	"created_at" bigint NOT NULL,
	CONSTRAINT "work_item_file_direction" CHECK (direction IN ('input', 'output')),
	CONSTRAINT "work_item_file_source" CHECK (source IN ('person', 'agent', 'source'))
);
--> statement-breakpoint
ALTER TABLE "work_item_file" ADD CONSTRAINT "work_item_file_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_file_content" ON "work_item_file" USING btree ("item_id","direction","filename","sha256");--> statement-breakpoint
CREATE INDEX "work_item_file_item" ON "work_item_file" USING btree ("item_id","created_at");