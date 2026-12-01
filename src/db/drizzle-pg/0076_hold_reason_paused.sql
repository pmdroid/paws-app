CREATE TABLE "startup_failure" (
	"repository" text NOT NULL,
	"signature" text NOT NULL,
	"item_id" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "startup_failure_repository_signature_item_id_pk" PRIMARY KEY("repository","signature","item_id")
);
--> statement-breakpoint
CREATE TABLE "startup_pause" (
	"repository" text PRIMARY KEY NOT NULL,
	"line" text NOT NULL,
	"since" bigint NOT NULL,
	"probe_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "item_hold" DROP CONSTRAINT "item_hold_check_1";--> statement-breakpoint
ALTER TABLE "item_hold" ADD CONSTRAINT "item_hold_check_1" CHECK (reason IN ('blocked','project','reconciling','snapshot','cap','slot','workspace','overlap','paused'));