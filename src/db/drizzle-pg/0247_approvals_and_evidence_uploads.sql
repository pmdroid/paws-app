CREATE TABLE "evidence_upload" (
	"id" text PRIMARY KEY NOT NULL,
	"evidence_id" text NOT NULL,
	"item_id" text NOT NULL,
	"sha256" text NOT NULL,
	"destination" text NOT NULL,
	"pull_request" bigint NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"url" text,
	"host_id" text,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "evidence_upload_file" UNIQUE("evidence_id","sha256","destination","pull_request"),
	CONSTRAINT "evidence_upload_state" CHECK (state IN ('waiting','sending','confirmed','failed','unsupported','uncertain'))
);
--> statement-breakpoint
ALTER TABLE "visual_review" ADD COLUMN "approval" jsonb;--> statement-breakpoint
ALTER TABLE "evidence_upload" ADD CONSTRAINT "evidence_upload_evidence_id_evidence_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."evidence"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_upload_item" ON "evidence_upload" USING btree ("item_id");