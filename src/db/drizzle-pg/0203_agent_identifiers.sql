ALTER TABLE "agent_model_catalog" DROP CONSTRAINT "agent_model_catalog_check_1";--> statement-breakpoint
ALTER TABLE "agent_model_probe" DROP CONSTRAINT "agent_model_probe_check_1";--> statement-breakpoint
ALTER TABLE "agent_session_snapshot" DROP CONSTRAINT "agent_session_snapshot_check_2";--> statement-breakpoint
ALTER TABLE "runner_agent_policy" DROP CONSTRAINT "runner_agent_policy_check_1";--> statement-breakpoint
ALTER TABLE "runner_execution_usage" DROP CONSTRAINT "runner_execution_usage_check_1";--> statement-breakpoint
ALTER TABLE "runner_login" DROP CONSTRAINT "runner_login_check_1";--> statement-breakpoint
ALTER TABLE "agent_account" DROP CONSTRAINT "agent_account_check_2";--> statement-breakpoint
ALTER TABLE "agent_account_health" DROP CONSTRAINT "agent_account_health_check_5";--> statement-breakpoint
ALTER TABLE "agent_model_catalog" ADD CONSTRAINT "agent_model_catalog_check_1" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "agent_model_probe" ADD CONSTRAINT "agent_model_probe_check_1" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "agent_session_snapshot" ADD CONSTRAINT "agent_session_snapshot_check_2" CHECK (agent IS NULL OR agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "runner_agent_policy" ADD CONSTRAINT "runner_agent_policy_check_1" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "runner_execution_usage" ADD CONSTRAINT "runner_execution_usage_check_1" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "runner_login" ADD CONSTRAINT "runner_login_check_1" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "agent_account" ADD CONSTRAINT "agent_account_check_2" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');--> statement-breakpoint
ALTER TABLE "agent_account_health" ADD CONSTRAINT "agent_account_health_check_5" CHECK (agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$');