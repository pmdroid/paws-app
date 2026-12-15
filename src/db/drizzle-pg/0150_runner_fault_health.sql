ALTER TABLE "agent_account_health" DROP CONSTRAINT "agent_account_health_check_1";--> statement-breakpoint
ALTER TABLE "agent_account_health" DROP CONSTRAINT "agent_account_health_check_6";--> statement-breakpoint
ALTER TABLE "agent_account_health" ADD CONSTRAINT "agent_account_health_check_1" CHECK (kind IN ('quota','auth','provider','model','subscription','runner'));--> statement-breakpoint
ALTER TABLE "agent_account_health" ADD CONSTRAINT "agent_account_health_check_6" CHECK (state IN ('ok','low','exhausted','auth_required','restricted','unsupported_model','mismatched','runner_fault'));