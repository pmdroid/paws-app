CREATE TABLE "session_index" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"at" bigint NOT NULL,
	"item_id" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"revision" bigint NOT NULL,
	"rules_version" integer NOT NULL,
	"left_out" integer DEFAULT 0 NOT NULL,
	"by_user_id" text,
	CONSTRAINT "session_index_state" CHECK (state in ('waiting','done','failed','hidden'))
);
--> statement-breakpoint
CREATE TABLE "session_passage" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"at" bigint NOT NULL,
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"paths" jsonb NOT NULL,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', regexp_replace(body, '[[:punct:]]+', ' ', 'g'))) STORED,
	CONSTRAINT "session_passage_seq" UNIQUE("item_id","seq"),
	CONSTRAINT "session_passage_kind" CHECK (kind in ('person','agent','plan','change'))
);
--> statement-breakpoint
ALTER TABLE "session_index" ADD CONSTRAINT "session_index_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_passage" ADD CONSTRAINT "session_passage_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_index_pending" ON "session_index" USING btree ("state","at","item_id");--> statement-breakpoint
CREATE INDEX "session_index_repo" ON "session_index" USING btree ("repository","workspace_id");--> statement-breakpoint
CREATE INDEX "session_passage_repo" ON "session_passage" USING btree ("workspace_id","repository","at");--> statement-breakpoint
CREATE INDEX "session_passage_search" ON "session_passage" USING gin ("search");