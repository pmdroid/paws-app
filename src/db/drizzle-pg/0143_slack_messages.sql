CREATE TABLE "slack_message" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"kind" text NOT NULL,
	"actor_kind" text NOT NULL,
	"slack_user_id" text,
	"ts" text,
	"event_id" text,
	"inbox_key" text,
	"outbox_id" bigint,
	"request_id" text NOT NULL,
	"reply_to" text,
	"state" text NOT NULL,
	"text" text NOT NULL,
	"edited_ts" text,
	"invalidated_at" bigint,
	"deleted_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "slack_message_seq" UNIQUE("conversation_id","seq"),
	CONSTRAINT "slack_message_request" UNIQUE("kind","request_id"),
	CONSTRAINT "slack_message_kind" CHECK (kind IN ('question', 'answer', 'follow_up')),
	CONSTRAINT "slack_message_actor" CHECK (actor_kind IN ('slack_channel', 'member', 'paws', 'schedule')),
	CONSTRAINT "slack_message_state" CHECK (state IN ('pending', 'answered', 'unanswered', 'stopped', 'delivering', 'confirmed', 'failed', 'withheld', 'uncertain'))
);
--> statement-breakpoint
ALTER TABLE "slack_message" ADD CONSTRAINT "slack_message_conversation_id_slack_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."slack_conversation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_message" ADD CONSTRAINT "slack_message_inbox_key_inbox_event_dedupe_key_fk" FOREIGN KEY ("inbox_key") REFERENCES "public"."inbox_event"("dedupe_key") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_message" ADD CONSTRAINT "slack_message_outbox_id_outbox_id_fk" FOREIGN KEY ("outbox_id") REFERENCES "public"."outbox"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_message_ts" ON "slack_message" USING btree ("conversation_id","ts") WHERE ts IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_message_event" ON "slack_message" USING btree ("conversation_id","event_id") WHERE event_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_message_outbox" ON "slack_message" USING btree ("outbox_id") WHERE outbox_id IS NOT NULL;