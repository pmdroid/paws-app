CREATE TABLE "notebook_use" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"item_id" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" text NOT NULL,
	"kind" text NOT NULL,
	"entry_ids" jsonb NOT NULL,
	"chars" integer NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "notebook_use_kind" CHECK (kind IN ('brief', 'read'))
);
--> statement-breakpoint
CREATE INDEX "notebook_use_scope" ON "notebook_use" USING btree ("workspace_id","scope_kind","scope_id","at");--> statement-breakpoint
CREATE INDEX "notebook_use_item" ON "notebook_use" USING btree ("item_id");