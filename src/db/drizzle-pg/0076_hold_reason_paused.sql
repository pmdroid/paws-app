CREATE TABLE "startup_pause" (
	"repository" text PRIMARY KEY NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"line" text,
	"since" bigint,
	"probe_at" bigint DEFAULT 0 NOT NULL,
	"probe_item_id" text
);
--> statement-breakpoint
ALTER TABLE "item_hold" DROP CONSTRAINT "item_hold_check_1";--> statement-breakpoint
ALTER TABLE "item_hold" ADD CONSTRAINT "item_hold_check_1" CHECK (reason IN ('blocked','project','reconciling','snapshot','cap','slot','workspace','overlap','paused'));