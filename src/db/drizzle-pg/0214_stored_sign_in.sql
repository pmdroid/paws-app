ALTER TABLE "workspace_mode" ADD COLUMN "sign_in" text;--> statement-breakpoint
ALTER TABLE "workspace_mode" ADD CONSTRAINT "workspace_mode_sign_in" CHECK (sign_in = 'linear');