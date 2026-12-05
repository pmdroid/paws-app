ALTER TABLE "agent_account" ADD COLUMN "auth" text;--> statement-breakpoint
ALTER TABLE "agent_usage" ADD COLUMN "billing" text;--> statement-breakpoint
ALTER TABLE "agent_account" ADD CONSTRAINT "agent_account_auth_check" CHECK ("agent_account"."auth" IN ('subscription', 'api_key'));--> statement-breakpoint
ALTER TABLE "agent_usage" ADD CONSTRAINT "agent_usage_billing_check" CHECK ("agent_usage"."billing" IN ('included', 'extra_usage', 'pay_per_use'));