CREATE TABLE "session_message" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"session_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"body" text NOT NULL,
	"request_key" text NOT NULL,
	"sequence" bigint NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "session_message_request_key_unique" UNIQUE("request_key"),
	CONSTRAINT "session_message_item_sequence_unique" UNIQUE("item_id","sequence"),
	CONSTRAINT "session_message_sequence_positive" CHECK (sequence > 0),
	CONSTRAINT "session_message_state" CHECK (state IN ('pending','delivering','delivered','refused'))
);
--> statement-breakpoint
ALTER TABLE "session_message" ADD CONSTRAINT "session_message_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_message_item_state" ON "session_message" USING btree ("item_id","state","sequence");--> statement-breakpoint
CREATE INDEX "session_message_pending" ON "session_message" USING btree ("item_id","sequence") WHERE state IN ('pending','delivering');