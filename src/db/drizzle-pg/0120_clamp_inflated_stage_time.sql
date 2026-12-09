UPDATE "work_item"
SET
  "implement_ms" = LEAST("implement_ms", GREATEST(0, (EXTRACT(EPOCH FROM now()) * 1000)::bigint - "created_at")),
  "fix_ms" = LEAST("fix_ms", GREATEST(0, (EXTRACT(EPOCH FROM now()) * 1000)::bigint - "created_at")),
  "closeout_ms" = LEAST("closeout_ms", GREATEST(0, (EXTRACT(EPOCH FROM now()) * 1000)::bigint - "created_at")),
  "agent_ms" = LEAST("agent_ms", GREATEST(0, (EXTRACT(EPOCH FROM now()) * 1000)::bigint - "created_at")),
  "awake_ms" = LEAST("awake_ms", GREATEST(0, (EXTRACT(EPOCH FROM now()) * 1000)::bigint - "created_at"))
WHERE "state" NOT IN ('completed', 'merged', 'cancelled', 'failed');
--> statement-breakpoint
UPDATE "work_item" SET "last_mono_ms" = NULL WHERE "last_mono_ms" IS NOT NULL;
