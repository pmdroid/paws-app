CREATE TABLE "paws_key_counter" (
	"prefix" text PRIMARY KEY NOT NULL,
	"last" bigint NOT NULL,
	CONSTRAINT "paws_key_counter_last" CHECK (last > 0)
);
--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "paws_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_paws_key" ON "work_item" USING btree ("paws_key") WHERE paws_key IS NOT NULL;