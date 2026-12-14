CREATE TABLE "slack_chat_input" (
	"request_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"conversation_id" text NOT NULL,
	"cutoff_ts" text NOT NULL,
	"cutoff_seq" bigint NOT NULL,
	"message_ids" jsonb NOT NULL,
	"sources" jsonb NOT NULL,
	"omitted" integer NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "slack_chat_input_request_id_attempt_pk" PRIMARY KEY("request_id","attempt")
);
--> statement-breakpoint
ALTER TABLE "slack_message" ADD COLUMN "sources" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_chat_input" ADD CONSTRAINT "slack_chat_input_conversation_id_slack_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."slack_conversation"("id") ON DELETE no action ON UPDATE no action;