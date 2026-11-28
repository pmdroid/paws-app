CREATE TABLE "item_hold_interval" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"reason" text NOT NULL,
	"blockers" jsonb NOT NULL,
	"files" jsonb NOT NULL,
	"started_at" bigint NOT NULL,
	"ended_at" bigint
);
--> statement-breakpoint
ALTER TABLE "item_hold_interval" ADD CONSTRAINT "item_hold_interval_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "item_hold_interval_open" ON "item_hold_interval" USING btree ("item_id") WHERE ended_at IS NULL;--> statement-breakpoint
CREATE INDEX "item_hold_interval_ended" ON "item_hold_interval" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "item_hold_interval_started" ON "item_hold_interval" USING btree ("started_at");