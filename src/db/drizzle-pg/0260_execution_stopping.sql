ALTER TABLE "execution" DROP CONSTRAINT "execution_check_state";--> statement-breakpoint
ALTER TABLE "execution" DROP CONSTRAINT "execution_check_away";--> statement-breakpoint
ALTER TABLE "execution" DROP CONSTRAINT "execution_check_ended";--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_check_state" CHECK ("execution"."state" IN ('waiting', 'working', 'away', 'stopping', 'done', 'failed', 'cancelled', 'unclear'));--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_check_away" CHECK ("execution"."state" NOT IN ('away', 'stopping') OR ("execution"."dispatch_id" IS NOT NULL AND "execution"."deadline_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_check_ended" CHECK (("execution"."ended_at" IS NULL) = ("execution"."state" IN ('waiting', 'working', 'away', 'stopping')));