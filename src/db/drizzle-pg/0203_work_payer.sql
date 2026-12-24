ALTER TABLE "work_item" ADD COLUMN "paid_by" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_paid_by" CHECK (paid_by IN ('member','workspace'));