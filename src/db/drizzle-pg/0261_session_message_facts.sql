CREATE TABLE "session_progress" (
	"session_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"identifier" text NOT NULL,
	"plan" jsonb NOT NULL,
	"agent_steps" jsonb,
	"host_plan" jsonb,
	"phase" text,
	"waits" jsonb,
	"restart_version" bigint,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "session_progress_pk" PRIMARY KEY("session_id","generation","identifier")
);
--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "about" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "concerns" text;--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "kept" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "about" text;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "author" text;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "series" text;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "series_number" bigint;--> statement-breakpoint
ALTER TABLE "session_message" ADD COLUMN "origin" jsonb;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_about" CHECK (about IN ('opened', 'ready', 'merged', 'closed', 'failed', 'limit', 'stopped', 'answer'));--> statement-breakpoint
ALTER TABLE "session_activity" ADD CONSTRAINT "session_activity_about" CHECK (about IN ('opened', 'ready', 'merged', 'closed', 'failed', 'limit', 'stopped'));--> statement-breakpoint
ALTER TABLE "session_activity" ADD CONSTRAINT "session_activity_author" CHECK (author IN ('person', 'person_message', 'agent'));--> statement-breakpoint
ALTER TABLE "session_activity" ADD CONSTRAINT "session_activity_series" CHECK ((series IS NULL) = (series_number IS NULL));--> statement-breakpoint
-- From here on the facts are saved with each message. Older rows get them once, from their keys.
UPDATE "session_activity" SET
	"about" = CASE
		WHEN "source_key" ~ '^(post|outbox):pull-request-opened:' THEN 'opened'
		WHEN "source_key" ~ '^(post|outbox):pull-request-ready:' THEN 'ready'
		WHEN "source_key" ~ '^(post|outbox):merged:' THEN 'merged'
		WHEN "source_key" ~ '^(post|outbox):closed:' THEN 'closed'
		WHEN "source_key" ~ '^(post|outbox):fail:' THEN 'failed'
		WHEN "source_key" ~ '^(post|outbox):cap:' THEN 'limit'
		WHEN "source_key" ~ '^(post|outbox):command:stop:' THEN 'stopped'
	END,
	"author" = CASE
		WHEN "source_key" ~ '^paws-action:(message|message-queued):' THEN 'person_message'
		WHEN "source_key" ~ '^paws-action:' THEN 'person'
		WHEN "source_key" ~ '^post:update:' THEN 'agent'
	END
WHERE "source_key" ~ '^(paws-action:|post:update:|(post|outbox):(pull-request-opened|pull-request-ready|merged|closed|fail|cap|command:stop):)';--> statement-breakpoint
UPDATE "session_activity" SET
	"series" = substring("source_key" from '^(?:post|outbox):(.*):[0-9]+$'),
	"series_number" = substring("source_key" from '[0-9]+$')::bigint
WHERE "source_key" ~ '^(post|outbox):((disk-full|linear-comments-waiting|reply):.*|.*:acp):[0-9]{1,15}$';--> statement-breakpoint
UPDATE "outbox" SET
	"about" = CASE
		WHEN "idempotency_key" LIKE 'pull-request-opened:%' THEN 'opened'
		WHEN "idempotency_key" LIKE 'pull-request-ready:%' THEN 'ready'
		WHEN "idempotency_key" LIKE 'merged:%' THEN 'merged'
		WHEN "idempotency_key" LIKE 'closed:%' THEN 'closed'
		WHEN "idempotency_key" LIKE 'fail:%' THEN 'failed'
		WHEN "idempotency_key" LIKE 'cap:%' THEN 'limit'
		WHEN "idempotency_key" LIKE 'command:stop:%' THEN 'stopped'
		WHEN "idempotency_key" LIKE 'paws-answer:%' THEN 'answer'
	END,
	"kept" = "idempotency_key" ~ '^(pull-request-ready|merged|closed|parent-summary|link-ask-reminder|paused-runner):'
WHERE "idempotency_key" ~ '^(pull-request-opened|pull-request-ready|merged|closed|fail|cap|command:stop|paws-answer|parent-summary|link-ask-reminder|paused-runner):';--> statement-breakpoint
UPDATE "outbox" SET "concerns" = "named"."owner"
FROM (
	SELECT "id", CASE
		WHEN split_part("idempotency_key", ':', 1) IN ('cap', 'fail') THEN split_part("idempotency_key", ':', 2)
		ELSE split_part("idempotency_key", ':', 1)
	END AS "owner"
	FROM "outbox"
	WHERE "op" = 'activity' OR split_part("idempotency_key", ':', 2) = 'pr'
) AS "named"
WHERE "outbox"."id" = "named"."id" AND (
	EXISTS (SELECT 1 FROM "work_item" WHERE "work_item"."id" = "named"."owner")
	OR EXISTS (SELECT 1 FROM "run" WHERE "run"."id" = "named"."owner")
);--> statement-breakpoint
UPDATE "outbox" SET "payload" = "payload" || jsonb_build_object('pullNumber', split_part("idempotency_key", ':', 3)::bigint)
WHERE "concerns" IS NOT NULL AND "idempotency_key" ~ '^[^:]+:pr:[0-9]{1,15}$';--> statement-breakpoint
UPDATE "outbox" SET "payload" = "payload" || jsonb_build_object('verdict', jsonb_build_object(
	'head', substring("idempotency_key" from '^[^:]+:verdict:(.+):[^:]+$'),
	'outcome', substring("idempotency_key" from '([^:]+)$')
))
WHERE "concerns" IS NOT NULL AND "idempotency_key" ~ '^[^:]+:(verdict:.+:[^:]+|exhausted)$';--> statement-breakpoint
UPDATE "outbox" SET "payload" = "payload" || jsonb_build_object('reviewerFault', substring("idempotency_key" from '^reviewer-fault:(.+):[^:]+:[^:]+$'))
WHERE "idempotency_key" ~ '^reviewer-fault:.+:[^:]+:[^:]+$';--> statement-breakpoint
INSERT INTO "session_progress" ("session_id", "generation", "identifier", "plan", "agent_steps", "host_plan", "phase", "waits", "restart_version", "updated_at")
SELECT DISTINCT ON ("ordering_key", "delivery_generation", "payload"->>'identifier')
	"ordering_key", "delivery_generation", "payload"->>'identifier', "payload"->'plan', "payload"->'agentSteps', "payload"->'hostPlan',
	"payload"->>'phase', "payload"->'waits', ("payload"->>'restartVersion')::bigint, "created_at"
FROM "outbox"
WHERE "target" = 'linear' AND "ordering_key" IS NOT NULL AND "payload"->>'identifier' IS NOT NULL
	AND jsonb_typeof("payload"->'plan') = 'array'
	AND ("status" <> 'dropped' OR "error" = 'This work has no source to post to.' OR "error" LIKE 'Sending with outbox%')
ORDER BY "ordering_key", "delivery_generation", "payload"->>'identifier', "id" DESC;--> statement-breakpoint
UPDATE "outbox" SET "payload" = "payload" - ARRAY['agentSteps', 'hostPlan', 'phase', 'restartVersion', 'waits']
WHERE "op" LIKE 'linear.session.%' AND "status" = 'pending';--> statement-breakpoint
UPDATE "session_message" SET "origin" = jsonb_build_object('instance', "inbound"."instance", 'eventId', "inbound"."event_id")
FROM "session_mirror_inbound" AS "inbound"
WHERE "session_message"."state" IN ('pending', 'delivering')
	AND right("session_message"."request_key", length(':mirror:' || "inbound"."instance" || ':' || "inbound"."event_id")) = ':mirror:' || "inbound"."instance" || ':' || "inbound"."event_id";--> statement-breakpoint
UPDATE "session_mirror_event" SET "payload" = ("payload"::jsonb
	|| CASE
		WHEN "kind" <> 'thought' THEN '{}'::jsonb
		WHEN "event_id" ~ '^activity:((post|outbox):)?(turn:ack|understood|fresh-budget|link-ask-reply):|:wait:|:keep:' THEN '{"detail":"quiet"}'::jsonb
		WHEN "event_id" ~ '^activity:((post|outbox):)?update:' THEN '{"detail":"detailed"}'::jsonb
		ELSE '{}'::jsonb
	END
	|| CASE
		WHEN "event_id" ~ '^activity:(outbox:)?(reply:remaining|merged:split|plan-filed|split-filed):' THEN '{"pawsLinks":true}'::jsonb
		ELSE '{}'::jsonb
	END)::text
WHERE "delivered_at" IS NULL AND "event_id" LIKE 'activity:%';--> statement-breakpoint
UPDATE "session_mirror_event" SET "payload" = ("session_mirror_event"."payload"::jsonb
	|| jsonb_build_object('origin', jsonb_build_object('instance', "inbound"."instance", 'eventId', "inbound"."event_id")))::text
FROM "session_mirror_inbound" AS "inbound"
WHERE "session_mirror_event"."delivered_at" IS NULL AND "session_mirror_event"."event_id" LIKE 'activity:%:mirror:%'
	AND right("session_mirror_event"."event_id", length(':mirror:' || "inbound"."instance" || ':' || "inbound"."event_id")) = ':mirror:' || "inbound"."instance" || ':' || "inbound"."event_id";
