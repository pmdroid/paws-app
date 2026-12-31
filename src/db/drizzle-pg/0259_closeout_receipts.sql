CREATE TABLE "verify_receipt" (
	"item_id" text NOT NULL,
	"binding" text NOT NULL,
	"key" text NOT NULL,
	"verdict" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "verify_receipt_item_id_binding_pk" PRIMARY KEY("item_id","binding")
);
--> statement-breakpoint
ALTER TABLE "work_execution" ADD COLUMN "dropped" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verify_receipt" ADD CONSTRAINT "verify_receipt_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;