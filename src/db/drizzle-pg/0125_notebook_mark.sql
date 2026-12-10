CREATE TABLE "notebook_mark" (
	"entry_id" text NOT NULL,
	"item_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" text NOT NULL,
	"verdict" text NOT NULL,
	"note" text,
	"at" bigint NOT NULL,
	CONSTRAINT "notebook_mark_entry_id_item_id_pk" PRIMARY KEY("entry_id","item_id"),
	CONSTRAINT "notebook_mark_verdict" CHECK (verdict IN ('useful', 'wrong'))
);
--> statement-breakpoint
CREATE INDEX "notebook_mark_scope" ON "notebook_mark" USING btree ("workspace_id","scope_kind","scope_id");