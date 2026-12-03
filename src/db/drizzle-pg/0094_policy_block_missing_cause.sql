ALTER TABLE "closeout_policy_block" DROP CONSTRAINT "closeout_policy_block_check_1";--> statement-breakpoint
ALTER TABLE "closeout_policy_block" ADD CONSTRAINT "closeout_policy_block_check_1" CHECK (cause IN ('policy_unreadable','policy_missing'));
