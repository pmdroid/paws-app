DROP INDEX "execution_open";--> statement-breakpoint
ALTER TABLE "work_execution" ALTER COLUMN "base" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "wait_record" ADD COLUMN "step" text;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_open" ON "execution" USING btree ("workspace_id","key") WHERE "execution"."ended_at" IS NULL AND "execution"."state" <> 'stopping';--> statement-breakpoint
ALTER TABLE "wait_record" ADD CONSTRAINT "wait_record_step" CHECK ("wait_record"."step" IN ('implement', 'closeout', 'pull_request', 'merge'));--> statement-breakpoint
ALTER TABLE "work_execution" ADD CONSTRAINT "work_execution_check_base" CHECK ("work_execution"."purpose" = 'implement' OR "work_execution"."base" IS NOT NULL);--> statement-breakpoint
-- Work that waits for its slot gets the turn that waits with it. A turn that is still out is enough.
WITH "clock" AS (
	SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "now"
), "waiting" AS (
	SELECT
		-- A ULID: ten characters of the time and sixteen random ones.
		(SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', (("clock"."now" >> (5 * "n")) & 31)::int + 1, 1), '' ORDER BY "n" DESC)
			FROM generate_series(0, 9) AS "n") || upper(right(replace(gen_random_uuid()::text, '-', ''), 16)) AS "id",
		"i"."id" AS "item_id",
		'turn:' || "i"."id" AS "key",
		"r"."workspace_id",
		"l"."team_id" AS "team",
		CASE WHEN "l"."session_id" IS NULL THEN "s"."started_by" END AS "by",
		"clock"."now"
	FROM "work_item" AS "i"
	JOIN "workflow_run" AS "r" ON "r"."item_id" = "i"."id" AND "r"."ended_at" IS NULL
	CROSS JOIN "clock"
	LEFT JOIN "linear_session" AS "l" ON "l"."session_id" = "i"."session_key"
	LEFT JOIN "work_start" AS "s" ON "s"."item_id" = "i"."id"
	WHERE "i"."state" = 'queued'
), "added" AS (
	INSERT INTO "execution" ("id", "workspace_id", "team", "kind", "key", "number", "input", "changes", "allowed_by", "limit_ms", "state", "created_at")
	SELECT "q"."id", "q"."workspace_id", "q"."team", 'runner', "q"."key",
		coalesce((SELECT max("e"."number") FROM "execution" AS "e" WHERE "e"."workspace_id" = "q"."workspace_id" AND "e"."key" = "q"."key"), 0) + 1,
		'{}', false, "q"."by", 1, 'waiting', "q"."now"
	FROM "waiting" AS "q"
	WHERE NOT EXISTS (
		SELECT 1 FROM "execution" AS "e"
		WHERE "e"."workspace_id" = "q"."workspace_id" AND "e"."key" = "q"."key" AND "e"."ended_at" IS NULL AND "e"."state" <> 'stopping'
	)
	RETURNING "id", "key"
)
INSERT INTO "work_execution" ("execution_id", "item_id", "purpose")
SELECT "a"."id", "q"."item_id", 'implement'
FROM "added" AS "a" JOIN "waiting" AS "q" ON "q"."id" = "a"."id";--> statement-breakpoint
-- Each step that has begun names the newest execution that did its work.
WITH "four" AS (
	SELECT "s"."run_id", "s"."name", "s"."state", "r"."workspace_id", "r"."item_id", "r"."definition"->'steps'->"s"."name"->>'use' AS "use"
	FROM "workflow_run" AS "r" JOIN "workflow_step" AS "s" ON "s"."run_id" = "r"."id"
	WHERE "r"."ended_at" IS NULL AND "r"."item_id" IS NOT NULL
), "newest" AS (
	SELECT "f"."run_id", "f"."name", CASE "f"."use"
		WHEN 'paws/implement' THEN (
			SELECT "e"."id" FROM "execution" AS "e" JOIN "work_execution" AS "w" ON "w"."execution_id" = "e"."id"
			WHERE "w"."item_id" = "f"."item_id" AND "w"."purpose" = 'implement' ORDER BY "e"."number" DESC LIMIT 1
		)
		WHEN 'paws/closeout' THEN (
			SELECT "e"."id" FROM "execution" AS "e" JOIN "work_execution" AS "w" ON "w"."execution_id" = "e"."id"
			WHERE "w"."item_id" = "f"."item_id" AND "w"."purpose" <> 'implement' ORDER BY "e"."created_at" DESC, "e"."id" DESC LIMIT 1
		)
		WHEN 'paws/pull-request' THEN (
			SELECT "e"."id" FROM "execution" AS "e"
			WHERE "e"."workspace_id" = "f"."workspace_id" AND "e"."key" = 'pull-request:' || "f"."item_id" ORDER BY "e"."number" DESC LIMIT 1
		)
		WHEN 'paws/merge' THEN (
			SELECT "e"."id" FROM "execution" AS "e"
			WHERE "e"."workspace_id" = "f"."workspace_id" AND "e"."key" = 'merge:' || "f"."item_id" ORDER BY "e"."number" DESC LIMIT 1
		)
	END AS "execution_id"
	FROM "four" AS "f" WHERE "f"."state" NOT IN ('open', 'skipped')
)
UPDATE "workflow_step" AS "s" SET "execution_id" = "n"."execution_id"
FROM "newest" AS "n"
WHERE "n"."run_id" = "s"."run_id" AND "n"."name" = "s"."name" AND "n"."execution_id" IS NOT NULL
	-- A merge step that already reads what was merged keeps that one.
	AND "s"."execution_id" IS NULL;--> statement-breakpoint
WITH "four" AS (
	SELECT "r"."item_id", "s"."state",
		array_position(ARRAY['paws/implement', 'paws/closeout', 'paws/pull-request', 'paws/merge'], "r"."definition"->'steps'->"s"."name"->>'use') AS "at"
	FROM "workflow_run" AS "r" JOIN "workflow_step" AS "s" ON "s"."run_id" = "r"."id"
	WHERE "r"."ended_at" IS NULL AND "r"."item_id" IS NOT NULL
), "place" AS (
	SELECT DISTINCT ON ("item_id") "item_id", "at", "state" FROM "four"
	WHERE "at" IS NOT NULL AND "state" NOT IN ('done', 'skipped') ORDER BY "item_id", "at"
)
UPDATE "wait_record" AS "w" SET "step" = (ARRAY['implement', 'closeout', 'pull_request', 'merge'])["p"."at"]
FROM "place" AS "p"
WHERE "p"."item_id" = "w"."item_id" AND NOT ("p"."at" = 1 AND "p"."state" IN ('open', 'ready'));--> statement-breakpoint
-- A later migration can't change a table that still has a trigger to run in this transaction.
SET CONSTRAINTS "workflow_step_status_changed" IMMEDIATE;--> statement-breakpoint
SET CONSTRAINTS "workflow_step_status_changed" DEFERRED;
