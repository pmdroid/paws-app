ALTER TABLE "agent_account" ADD COLUMN "model_pin" text;--> statement-breakpoint
ALTER TABLE "agent_account" ADD COLUMN "route_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_account" ADD CONSTRAINT "agent_account_route_revision_check" CHECK ("agent_account"."route_revision" >= 0);--> statement-breakpoint
ALTER TABLE "agent_account" ADD CONSTRAINT "agent_account_model_pin_check" CHECK ("agent_account"."model_pin" ~ '^[^[:space:]]+$');