ALTER TABLE "work_item" RENAME COLUMN "linear_project_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "work_item" RENAME COLUMN "linear_project_name" TO "project_name";--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "labels" jsonb DEFAULT '[]'::jsonb NOT NULL;