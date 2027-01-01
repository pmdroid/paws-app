ALTER TABLE "notebook_change" ADD COLUMN "before_meta" jsonb;--> statement-breakpoint
ALTER TABLE "notebook_change" ADD COLUMN "after_meta" jsonb;--> statement-breakpoint
ALTER TABLE "notebook_entry" ADD COLUMN "triggers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notebook_entry" ADD COLUMN "scope_globs" jsonb DEFAULT '[]'::jsonb NOT NULL;