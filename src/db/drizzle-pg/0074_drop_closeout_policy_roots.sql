DELETE FROM "setting"
WHERE "key" = 'settings.closeout'
  AND "value"::jsonb -> 'projects' IS NOT NULL
  AND "value"::jsonb - 'projects' = '{}'::jsonb;
--> statement-breakpoint
UPDATE "setting"
SET "value" = ("value"::jsonb - 'projects')::text
WHERE "key" = 'settings.closeout'
  AND "value"::jsonb -> 'projects' IS NOT NULL;
