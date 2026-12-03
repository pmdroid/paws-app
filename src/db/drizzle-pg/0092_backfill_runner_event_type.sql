UPDATE "runner_event"
SET "type" = "payload" ->> 'type'
WHERE "key_id" IS NULL AND "type" IS NULL
  AND jsonb_typeof("payload" -> 'type') = 'string';
