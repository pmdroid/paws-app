-- Retros no longer run: end the ones in flight so they hold no runner slot or account.
UPDATE "retro_dispatch" SET
  "released_at" = (extract(epoch from clock_timestamp()) * 1000)::bigint,
  "release_reason" = CASE WHEN "result" IS NULL THEN 'teardown' ELSE 'result' END,
  "cancel_requested_at" = coalesce("cancel_requested_at", (extract(epoch from clock_timestamp()) * 1000)::bigint),
  "settled_at" = coalesce("settled_at", (extract(epoch from clock_timestamp()) * 1000)::bigint)
WHERE "released_at" IS NULL;--> statement-breakpoint
UPDATE "retro" SET
  "state" = 'abandoned',
  "owner" = NULL,
  "owner_expires_at" = NULL,
  "updated_at" = (extract(epoch from clock_timestamp()) * 1000)::bigint
WHERE "state" IN ('collecting', 'queued', 'generating');
