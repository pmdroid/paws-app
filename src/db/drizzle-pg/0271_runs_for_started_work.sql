-- Work that had started and not ended goes on in a run of the built-in flow, at the step where it was.
WITH "clock" AS (
  SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "now"
), "started" AS (
  SELECT
    -- A ULID: ten characters of the time and sixteen random ones.
    (SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', (("clock"."now" >> (5 * "n")) & 31)::int + 1, 1), '' ORDER BY "n" DESC)
      FROM generate_series(0, 9) AS "n") || upper(right(replace(gen_random_uuid()::text, '-', ''), 16)) AS "run_id",
    "i"."id" AS "item_id",
    "clock"."now",
    "place"."workspace_id",
    coalesce("s"."started_by", "i"."owner_user_id") AS "by",
    jsonb_build_object(
      'title', "i"."title",
      'text', left(
        coalesce("i"."brief"->'issue'->>'description', '')
          || coalesce(E'\n\nAcceptance criteria:\n' || nullif("i"."brief"->'issue'->>'acceptanceCriteria', ''), ''),
        17000
      ),
      'repository', coalesce(
        CASE WHEN "r"."repo" = '' THEN "r"."owner" ELSE "r"."owner" || '/' || "r"."repo" END,
        "s"."repository",
        ''
      )
    ) || CASE
      WHEN "i"."issue_provider" IS NULL OR "i"."issue_url" IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('link', "i"."issue_url")
    END AS "input",
    CASE coalesce(
      -- Work that waits for a person, stopped or failed is at the step of the last state that has one.
      CASE WHEN "i"."state" IN ('queued', 'running', 'verifying', 'merge_queue') THEN "i"."state" END,
      (SELECT "e"."to_state" FROM "work_item_event" AS "e"
        WHERE "e"."item_id" = "i"."id" AND "e"."to_state" IN ('queued', 'running', 'verifying', 'merge_queue')
        ORDER BY "e"."version" DESC LIMIT 1),
      'queued'
    ) WHEN 'merge_queue' THEN 2 WHEN 'verifying' THEN 1 ELSE 0 END AS "done"
  FROM "work_item" AS "i"
  CROSS JOIN "clock"
  LEFT JOIN "work_start" AS "s" ON "s"."item_id" = "i"."id"
  LEFT JOIN "work_item_repository" AS "r" ON "r"."item_id" = "i"."id"
  -- Older work has no saved start, so it belongs to the workspace of its Linear session, or to the only one.
  CROSS JOIN LATERAL (
    SELECT coalesce(
      "s"."workspace_id",
      (SELECT "w"."id" FROM "linear_session" AS "l" JOIN "workspace" AS "w" ON "w"."linear_organization_id" = "l"."organization_id"
        WHERE "l"."session_id" = "i"."session_key"),
      (SELECT min("w"."id") FROM "workspace" AS "w" HAVING count(*) = 1)
    ) AS "workspace_id"
  ) AS "place"
  WHERE "i"."state" NOT IN ('completed', 'merged', 'cancelled')
    AND ("i"."state" NOT IN ('proposed', 'planning') OR "s"."started_at" IS NOT NULL)
    AND "place"."workspace_id" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "workflow_run" AS "o" WHERE "o"."item_id" = "i"."id" AND "o"."ended_at" IS NULL)
), "run" AS (
  INSERT INTO "workflow_run" (
    "id", "workspace_id", "workflow", "subject", "version", "trigger", "definition",
    "input", "content", "item_id", "why", "state", "created_at", "updated_at"
  )
  SELECT
    "run_id", "workspace_id", 'paws/issue-to-merge', 'paws:' || "item_id",
    1 + coalesce((SELECT max("o"."version") FROM "workflow_run" AS "o"
      WHERE "o"."workspace_id" = "started"."workspace_id" AND "o"."workflow" = 'paws/issue-to-merge'
        AND "o"."subject" = 'paws:' || "started"."item_id"), 0),
    'paws/issue',
    '{
      "title": "Normal issue",
      "trigger": [{ "use": "paws/issue", "with": {} }],
      "steps": {
        "implement": { "use": "paws/implement", "with": {}, "takes": { "plan": "trigger" }, "optional": false },
        "closeout": { "use": "paws/closeout", "with": {}, "takes": { "change": "implement" }, "optional": false },
        "pr": { "use": "paws/pull-request", "with": {}, "takes": { "passed": "closeout" }, "optional": false },
        "merge": { "use": "paws/merge", "with": {}, "takes": { "pull": "pr" }, "optional": false }
      },
      "repositories": []
    }'::jsonb,
    jsonb_build_object('value', "input"), 'started-before-runs', "item_id", 'shipped', 'running', "now", "now"
  FROM "started"
), "step" AS (
  INSERT INTO "workflow_step" ("run_id", "name", "state", "by")
  SELECT "run_id", "name",
    CASE WHEN "at" < "done" THEN 'done' WHEN "at" = "done" AND "at" < 2 THEN 'running' ELSE 'open' END,
    CASE WHEN "at" = 0 THEN "by" END
  FROM "started" CROSS JOIN (VALUES ('implement', 0), ('closeout', 1), ('pr', 2), ('merge', 3)) AS "four" ("name", "at")
)
-- The run then takes in the commits of its work.
INSERT INTO "job" ("queue", "job_key", "payload", "run_at", "created_at")
SELECT 'workflows.item', 'flow:' || "run_id" || ':start', jsonb_build_object('run', "run_id"), "now", "now"
FROM "started";--> statement-breakpoint
-- A later migration can't change a table that still has a trigger to run in this transaction.
SET CONSTRAINTS "workflow_run_status_added" IMMEDIATE;--> statement-breakpoint
SET CONSTRAINTS "workflow_run_status_added" DEFERRED;
