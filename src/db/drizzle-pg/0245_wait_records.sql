CREATE TABLE "wait_record" (
	"item_id" text NOT NULL,
	"reason" text NOT NULL,
	"item_state" text NOT NULL,
	"line" text NOT NULL,
	"detail" jsonb NOT NULL,
	"since" bigint NOT NULL,
	"look_at" bigint,
	"deadline_at" bigint,
	"at_deadline" text,
	"question_id" text,
	CONSTRAINT "wait_record_item_id_reason_pk" PRIMARY KEY("item_id","reason"),
	CONSTRAINT "wait_record_deadline" CHECK ((deadline_at IS NULL) = (at_deadline IS NULL) AND at_deadline IN ('ask','retry','fail'))
);
--> statement-breakpoint
ALTER TABLE "wait_record" ADD CONSTRAINT "wait_record_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wait_record" ADD CONSTRAINT "wait_record_question_id_question_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."question"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wait_record_question" ON "wait_record" USING btree ("question_id");