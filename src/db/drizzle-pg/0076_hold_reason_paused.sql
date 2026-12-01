CREATE TABLE "startup_pause" (
	"repository" text PRIMARY KEY NOT NULL,
	"line" text NOT NULL,
	"since" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "item_hold" DROP CONSTRAINT "item_hold_check_1";--> statement-breakpoint
ALTER TABLE "item_hold" ADD CONSTRAINT "item_hold_check_1" CHECK (reason IN ('blocked','project','reconciling','snapshot','cap','slot','workspace','overlap','paused'));