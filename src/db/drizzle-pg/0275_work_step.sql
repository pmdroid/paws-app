ALTER TABLE "workflow_step" ADD COLUMN "work_step" text;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD COLUMN "interrupted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD CONSTRAINT "workflow_step_work_step" CHECK ("workflow_step"."work_step" IN ('implement', 'closeout', 'pull_request', 'merge'));--> statement-breakpoint
UPDATE "workflow_step" AS "s" SET "work_step" = CASE "r"."definition"->'steps'->"s"."name"->>'use'
	WHEN 'paws/implement' THEN 'implement'
	WHEN 'paws/closeout' THEN 'closeout'
	WHEN 'paws/pull-request' THEN 'pull_request'
	WHEN 'paws/merge' THEN 'merge'
END
FROM "workflow_run" AS "r"
WHERE "r"."id" = "s"."run_id"
	AND "r"."definition"->'steps'->"s"."name"->>'use' IN ('paws/implement', 'paws/closeout', 'paws/pull-request', 'paws/merge');--> statement-breakpoint
-- Work whose turn or Closeout was lost goes on from the first step that isn't done.
UPDATE "workflow_step" AS "s" SET "interrupted" = true
FROM "workflow_run" AS "r" JOIN "work_item" AS "i" ON "i"."id" = "r"."item_id"
WHERE "r"."id" = "s"."run_id" AND "r"."ended_at" IS NULL AND "i"."state" = 'recovering' AND "s"."state" <> 'done'
	AND ("s"."work_step" = 'implement' OR ("s"."work_step" = 'closeout' AND NOT EXISTS (
		SELECT 1 FROM "workflow_step" AS "o"
		WHERE "o"."run_id" = "s"."run_id" AND "o"."work_step" = 'implement' AND "o"."state" <> 'done'
	)));--> statement-breakpoint
-- A later migration can't change a table that still has a trigger to run in this transaction.
SET CONSTRAINTS "workflow_step_status_changed" IMMEDIATE;--> statement-breakpoint
SET CONSTRAINTS "workflow_step_status_changed" DEFERRED;
