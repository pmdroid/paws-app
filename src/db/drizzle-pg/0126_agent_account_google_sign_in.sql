ALTER TABLE "agent_account" ADD COLUMN "sign_in_method" text;--> statement-breakpoint
ALTER TABLE "agent_account" ADD COLUMN "google_terms_accepted_by" text;--> statement-breakpoint
ALTER TABLE "agent_account" ADD COLUMN "google_terms_accepted_at" bigint;--> statement-breakpoint
ALTER TABLE "agent_account" ADD CONSTRAINT "agent_account_sign_in_method_check" CHECK ("agent_account"."sign_in_method" IN ('google-ai-plan'));