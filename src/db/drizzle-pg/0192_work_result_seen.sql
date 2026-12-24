CREATE TABLE "work_result_seen" (
	"user_id" text NOT NULL,
	"item_id" text NOT NULL,
	"seen_at" bigint NOT NULL,
	CONSTRAINT "work_result_seen_user_id_item_id_pk" PRIMARY KEY("user_id","item_id")
);
--> statement-breakpoint
ALTER TABLE "work_result_seen" ADD CONSTRAINT "work_result_seen_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_result_seen" ADD CONSTRAINT "work_result_seen_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;