ALTER TABLE "ci_rerun" ADD COLUMN "source" text DEFAULT 'automatic' NOT NULL;--> statement-breakpoint
ALTER TABLE "ci_rerun" ADD COLUMN "agent_turn_version" integer;--> statement-breakpoint
ALTER TABLE "ci_rerun" DROP CONSTRAINT "ci_rerun_item_id_head_sha_pk";--> statement-breakpoint
ALTER TABLE "ci_rerun" ADD CONSTRAINT "ci_rerun_item_id_head_sha_source_pk" PRIMARY KEY("item_id","head_sha","source");
