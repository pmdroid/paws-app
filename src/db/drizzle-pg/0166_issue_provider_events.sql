CREATE TABLE "issue_provider_cursor" (
	"instance" text PRIMARY KEY NOT NULL,
	"cursor" text,
	"polled_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_provider_event" (
	"dedupe_key" text PRIMARY KEY NOT NULL,
	"instance" text NOT NULL,
	"event_id" text NOT NULL,
	"external_id" text NOT NULL,
	"issue_key" text,
	"event" text NOT NULL,
	"outcome" text,
	"actor_id" text,
	"close_outcome" text,
	"source" text NOT NULL,
	"delivery_id" text,
	"occurred_at_ms" bigint NOT NULL,
	"received_at" bigint NOT NULL,
	"handled_at" bigint,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" bigint,
	"claimed_by" text,
	"claim_expires_at" bigint,
	"last_error" text,
	CONSTRAINT "issue_provider_event_kind" CHECK (event IN ('start_requested', 'issue_changed', 'issue_closed')),
	CONSTRAINT "issue_provider_event_source" CHECK (source IN ('webhook', 'poll')),
	CONSTRAINT "issue_provider_event_close_outcome" CHECK (close_outcome IS NULL OR close_outcome IN ('completed', 'cancelled')),
	CONSTRAINT "issue_provider_event_handled" CHECK ((handled_at IS NULL) = (outcome IS NULL))
);
--> statement-breakpoint
CREATE INDEX "issue_provider_event_pending" ON "issue_provider_event" USING btree ("received_at") WHERE handled_at IS NULL;--> statement-breakpoint
CREATE INDEX "issue_provider_event_issue" ON "issue_provider_event" USING btree ("instance","external_id","occurred_at_ms");