ALTER TABLE "work_item_task" ADD COLUMN "plan_scope" text;--> statement-breakpoint
ALTER TABLE "work_item_task" ADD CONSTRAINT "work_item_task_check_3" CHECK (plan_scope IN ('project'));