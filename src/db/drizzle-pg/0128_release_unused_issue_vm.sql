DROP INDEX "issue_vm_item_live";--> statement-breakpoint
ALTER TABLE "issue_vm" ADD COLUMN "released_at" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_vm_item_live" ON "issue_vm" USING btree ("item_id") WHERE state NOT IN ('deleted','failed') AND released_at IS NULL;