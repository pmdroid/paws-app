CREATE TABLE "session_progress" (
	"session_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"identifier" text NOT NULL,
	"progress" jsonb NOT NULL,
	CONSTRAINT "session_progress_session_id_generation_identifier_pk" PRIMARY KEY("session_id","generation","identifier")
);
--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "about" text;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "about" text;--> statement-breakpoint
ALTER TABLE "session_activity" ADD COLUMN "author" text;--> statement-breakpoint
-- From here on the facts are saved with each message. Older rows get them once, from their keys.
UPDATE "session_activity" SET
	"about" = CASE
		-- As a thought through the outbox it kept progress quiet, but never left a session to finish.
		WHEN "source_key" LIKE 'outbox:pull-request-opened:%' AND "kind" = 'thought' THEN 'ready'
		WHEN "source_key" ~ '^(post|outbox):pull-request-opened:' THEN 'opened'
		WHEN "source_key" ~ '^(post|outbox):pull-request-ready:' THEN 'ready'
		WHEN "source_key" ~ '^(post|outbox):(merged|closed):' THEN substring("source_key" from 'merged|closed')
		WHEN "source_key" ~ '^(post|outbox):fail:' THEN 'failed'
		WHEN "source_key" ~ '^(post|outbox):cap:' THEN 'limit'
		WHEN "source_key" ~ '^(post|outbox):command:stop:' THEN 'stopped'
		WHEN "source_key" ~ '^(post|outbox):disk-full:' THEN 'disk_full'
		WHEN "source_key" ~ '^(post|outbox):linear-comments-waiting:' THEN 'comments_waiting'
	END,
	"author" = CASE
		WHEN "source_key" ~ '^paws-action:(message|message-queued):' THEN 'person_message'
		WHEN "source_key" LIKE 'paws-action:%' THEN 'person'
		WHEN "source_key" LIKE 'post:update:%' THEN 'agent'
	END;--> statement-breakpoint
UPDATE "outbox" SET "about" = CASE
	WHEN "idempotency_key" ~ '^(merged|closed):' THEN substring("idempotency_key" from 'merged|closed')
	WHEN "idempotency_key" LIKE 'pull-request-opened:%' THEN 'opened'
	WHEN "idempotency_key" LIKE 'pull-request-ready:%' THEN 'ready'
	WHEN "idempotency_key" LIKE 'fail:%' THEN 'failed'
	WHEN "idempotency_key" LIKE 'cap:%' THEN 'limit'
	WHEN "idempotency_key" LIKE 'command:stop:%' THEN 'stopped'
	WHEN "idempotency_key" LIKE 'paws-answer:%' THEN 'answer'
	WHEN "idempotency_key" ~ '^(parent-summary|link-ask-reminder|paused-runner):' THEN 'kept'
END;--> statement-breakpoint
UPDATE "outbox" SET "payload" = "payload" || jsonb_build_object('reviewerFault', substring("idempotency_key" from '^reviewer-fault:(.+):[^:]+:[^:]+$'))
WHERE "idempotency_key" ~ '^reviewer-fault:.+:[^:]+:[^:]+$';--> statement-breakpoint
-- A restart skipped a dropped plan. Ending the work read it too, so it counts where nothing else is left.
INSERT INTO "session_progress" ("session_id", "generation", "identifier", "progress")
SELECT DISTINCT ON ("ordering_key", "delivery_generation", "payload"->>'identifier')
	"ordering_key", "delivery_generation", "payload"->>'identifier', "payload"
FROM "outbox"
WHERE "target" = 'linear' AND "op" LIKE 'linear.session.%' AND "ordering_key" IS NOT NULL
	AND "payload"->>'identifier' IS NOT NULL AND jsonb_typeof("payload"->'plan') = 'array'
ORDER BY "ordering_key", "delivery_generation", "payload"->>'identifier',
	("status" <> 'dropped' OR COALESCE("error", '') ~ '^(This work has no source to post to|Sending with outbox)') DESC,
	"id" DESC;
