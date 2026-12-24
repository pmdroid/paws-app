-- Every filed issue stored before follow-up work lived in Paws came from Linear.
ALTER TABLE "review_finding_issue" RENAME COLUMN "linear_issue_id" TO "source_ref";--> statement-breakpoint
ALTER TABLE "review_finding_issue" ADD COLUMN "source_kind" text DEFAULT 'linear' NOT NULL;--> statement-breakpoint
ALTER TABLE "review_finding_issue" ALTER COLUMN "source_kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "item_filed_issue" RENAME COLUMN "linear_issue_id" TO "source_ref";--> statement-breakpoint
ALTER TABLE "item_filed_issue" DROP CONSTRAINT "item_filed_issue_item_id_linear_issue_id_pk";--> statement-breakpoint
ALTER TABLE "item_filed_issue" ADD COLUMN "source_kind" text DEFAULT 'linear' NOT NULL;--> statement-breakpoint
ALTER TABLE "item_filed_issue" ALTER COLUMN "source_kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "item_filed_issue" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_filed_issue" ADD CONSTRAINT "item_filed_issue_item_id_source_kind_source_ref_pk" PRIMARY KEY("item_id","source_kind","source_ref");--> statement-breakpoint
ALTER TABLE "item_filed_issue" ADD CONSTRAINT "item_filed_issue_source_kind" CHECK (source_kind ~ '^[a-z][a-z0-9_-]*$');--> statement-breakpoint
ALTER TABLE "plan_proposal" ALTER COLUMN "parent_issue_id" DROP NOT NULL;
