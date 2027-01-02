CREATE TABLE "work_issue" (
	"item_id" text PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"started_by" text NOT NULL,
	"version" bigint NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"tries" integer DEFAULT 0 NOT NULL,
	"next_at" bigint,
	"locked_until" bigint,
	"sent_at" bigint,
	"provider" text,
	"label" text,
	"instance" text,
	"place" text,
	"issue_external_id" text,
	"issue_key" text,
	"issue_url" text,
	"text_hash" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "work_issue_state" CHECK (state IN ('claimed','created','uncertain','refused')),
	CONSTRAINT "work_issue_address" CHECK (state <> 'created' OR (issue_external_id IS NOT NULL AND issue_key IS NOT NULL AND provider IS NOT NULL AND instance IS NOT NULL)),
	CONSTRAINT "work_issue_next" CHECK (state <> 'claimed' OR next_at IS NOT NULL),
	CONSTRAINT "work_issue_sent" CHECK (sent_at IS NULL OR (provider IS NOT NULL AND instance IS NOT NULL AND place IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "work_start" ADD COLUMN "in_paws" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "work_issue" ADD CONSTRAINT "work_issue_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_issue" ADD CONSTRAINT "work_issue_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_issue" ADD CONSTRAINT "work_issue_started_by_workspace_user_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_issue_request" ON "work_issue" USING btree ("request_id");
--> statement-breakpoint
UPDATE "work_start" SET "in_paws" = true
WHERE EXISTS (
	SELECT 1 FROM "item_filed_issue" f
	WHERE f.source_kind = 'item' AND f.source_ref = "work_start".item_id
);
