ALTER TABLE "work_item_event" ADD COLUMN "from_step" text;--> statement-breakpoint
ALTER TABLE "work_item_event" ADD COLUMN "to_step" text;--> statement-breakpoint
ALTER TABLE "work_item_event" ADD CONSTRAINT "work_item_event_from_step" CHECK ("work_item_event"."from_step" IN ('implement', 'closeout', 'pull_request', 'merge'));--> statement-breakpoint
ALTER TABLE "work_item_event" ADD CONSTRAINT "work_item_event_to_step" CHECK ("work_item_event"."to_step" IN ('implement', 'closeout', 'pull_request', 'merge'));--> statement-breakpoint
-- An event without a step of its own, like a question or a pause, left the work at the step before.
WITH "own" AS (
	SELECT "id", "item_id", CASE
		WHEN "to_state" IN ('queued', 'running') THEN 'implement'
		WHEN "to_state" IN ('verifying', 'completed') THEN 'closeout'
		WHEN "to_state" = 'merge_queue' THEN 'pull_request'
		WHEN "to_state" = 'merged' THEN 'merge'
	END AS "step"
	FROM "work_item_event"
), "counted" AS (
	SELECT *, count("step") OVER (PARTITION BY "item_id" ORDER BY "id") AS "stretch" FROM "own"
), "filled" AS (
	SELECT "id", "item_id", max("step") OVER (PARTITION BY "item_id", "stretch") AS "step" FROM "counted"
), "pairs" AS (
	SELECT "id", "step", lag("step") OVER (PARTITION BY "item_id" ORDER BY "id") AS "before" FROM "filled"
)
UPDATE "work_item_event" AS "e" SET "from_step" = "p"."before", "to_step" = "p"."step"
FROM "pairs" AS "p"
WHERE "p"."id" = "e"."id" AND ("p"."before" IS NOT NULL OR "p"."step" IS NOT NULL);--> statement-breakpoint
-- The four steps said where the work is only a moment after it got there. From now on they say it at once, so those of open runs catch up.
WITH "four" AS (
	SELECT "s"."run_id", "s"."name", "s"."state", "s"."execution_id", "s"."gives", "i"."id" AS "item_id", "i"."state" AS "item",
		"r"."definition",
		array_position(ARRAY['paws/implement', 'paws/closeout', 'paws/pull-request', 'paws/merge'], "r"."definition"->'steps'->"s"."name"->>'use') - 1 AS "at"
	FROM "workflow_run" AS "r"
	JOIN "work_item" AS "i" ON "i"."id" = "r"."item_id"
	JOIN "workflow_step" AS "s" ON "s"."run_id" = "r"."id"
	LEFT JOIN "work_start" AS "w" ON "w"."item_id" = "i"."id"
	WHERE "r"."ended_at" IS NULL
		AND "i"."state" NOT IN ('proposed', 'planning', 'cancelled')
		AND ("w"."item_id" IS NULL OR "w"."started_at" IS NOT NULL)
), "place" AS (
	SELECT "run_id", CASE
		WHEN "item" IN ('queued', 'running') THEN 0
		WHEN "item" = 'verifying' THEN 1
		WHEN "item" = 'merge_queue' THEN 2
		ELSE coalesce((
			SELECT CASE "e"."to_step" WHEN 'implement' THEN 0 WHEN 'closeout' THEN 1 ELSE 2 END
			FROM "work_item_event" AS "e" WHERE "e"."item_id" = "four"."item_id" AND "e"."to_step" IS NOT NULL
			ORDER BY "e"."id" DESC LIMIT 1
		), 0)
	END AS "done"
	FROM "four" WHERE "at" = 0 AND "state" <> 'skipped'
), "now" AS (
	SELECT "f"."run_id", "f"."name", CASE
		WHEN "f"."item" = 'completed' THEN CASE WHEN "f"."at" < 2 THEN 'done' ELSE 'skipped' END
		WHEN "f"."item" = 'merged' AND "f"."at" < 3 THEN 'done'
		WHEN "f"."item" = 'merged' THEN CASE
			WHEN "f"."execution_id" IS NOT NULL OR "f"."state" IN ('done', 'skipped') THEN "f"."state"
			WHEN EXISTS (
				SELECT 1 FROM jsonb_each("f"."definition"->'steps') AS "step" ("name", "value"), jsonb_each("step"."value"->'takes') AS "taken" ("port", "value")
				WHERE "taken"."value" @> to_jsonb("f"."name")
			) THEN 'ready'
			ELSE 'done'
		END
		WHEN "f"."at" < "p"."done" THEN 'done'
		WHEN "p"."done" < 2 AND "f"."at" > "p"."done" THEN 'open'
		WHEN "f"."item" IN ('failed', 'manual') THEN CASE
			WHEN "f"."at" < 2 OR "f"."at" = (
				SELECT min("o"."at") FROM "four" AS "o" WHERE "o"."run_id" = "f"."run_id" AND "o"."at" >= 2 AND "o"."state" <> 'done'
			) THEN 'failed'
			ELSE "f"."state"
		END
		WHEN "f"."at" < 2 THEN 'running'
		ELSE "f"."state"
	END AS "state"
	FROM "four" AS "f" JOIN "place" AS "p" ON "p"."run_id" = "f"."run_id"
	WHERE "f"."at" IS NOT NULL
)
UPDATE "workflow_step" AS "s" SET "state" = "now"."state", "reason" = NULL
FROM "now"
WHERE "now"."run_id" = "s"."run_id" AND "now"."name" = "s"."name" AND "now"."state" <> "s"."state";--> statement-breakpoint
UPDATE "workflow_run" AS "r" SET "closed" = 'stopped', "state" = 'stopped',
	"ended_at" = (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
	"updated_at" = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM "work_item" AS "i"
WHERE "i"."id" = "r"."item_id" AND "r"."ended_at" IS NULL AND "i"."state" = 'cancelled'
	AND NOT EXISTS (
		SELECT 1 FROM "workflow_step" AS "s"
		WHERE "s"."run_id" = "r"."id" AND "s"."state" = 'skipped'
			AND "r"."definition"->'steps'->"s"."name"->>'use' IN ('paws/implement', 'paws/pull-request', 'paws/merge')
	);--> statement-breakpoint
-- Work that failed stops its run there, unless another step still goes on.
UPDATE "workflow_run" AS "r" SET "state" = 'stopped'
FROM "work_item" AS "i"
WHERE "i"."id" = "r"."item_id" AND "r"."ended_at" IS NULL AND "r"."state" <> 'stopped' AND "i"."state" IN ('failed', 'manual')
	AND EXISTS (SELECT 1 FROM "workflow_step" AS "s" WHERE "s"."run_id" = "r"."id" AND "s"."state" = 'failed')
	AND NOT EXISTS (SELECT 1 FROM "workflow_step" AS "s" WHERE "s"."run_id" = "r"."id" AND "s"."state" IN ('ready', 'running', 'asking'));--> statement-breakpoint
-- A later migration can't change a table that still has a trigger to run in this transaction.
SET CONSTRAINTS "workflow_run_status_changed", "workflow_step_status_changed" IMMEDIATE;--> statement-breakpoint
SET CONSTRAINTS "workflow_run_status_changed", "workflow_step_status_changed" DEFERRED;
