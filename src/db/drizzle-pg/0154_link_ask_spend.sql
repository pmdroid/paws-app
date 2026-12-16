ALTER TABLE "link_ask" DROP CONSTRAINT "link_ask_check_1";--> statement-breakpoint
ALTER TABLE "link_ask" ADD COLUMN "spend" jsonb;--> statement-breakpoint
ALTER TABLE "link_ask" ADD CONSTRAINT "link_ask_check_1" CHECK (kind IN ('bypass', 'screenshots', 'risk', 'question', 'rounds', 'rule', 'spend'));