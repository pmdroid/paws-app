ALTER TABLE "work_item" ADD COLUMN "delivery" text DEFAULT 'merge' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "delivered_head" text;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_delivery" CHECK (delivery IN ('merge', 'local_branch'));--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_delivered_head" CHECK (delivered_head IS NULL OR delivery = 'local_branch');