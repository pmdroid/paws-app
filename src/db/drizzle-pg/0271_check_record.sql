CREATE TABLE "check_record" (
	"item_id" text NOT NULL,
	"commit_sha" text NOT NULL,
	"record" jsonb NOT NULL,
	"recorded_at" bigint NOT NULL,
	CONSTRAINT "check_record_item_id_commit_sha_pk" PRIMARY KEY("item_id","commit_sha")
);
--> statement-breakpoint
ALTER TABLE "check_record" ADD CONSTRAINT "check_record_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;