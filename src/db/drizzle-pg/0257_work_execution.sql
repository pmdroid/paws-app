CREATE TABLE "work_execution" (
	"execution_id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"purpose" text NOT NULL,
	"base" text NOT NULL,
	"head" text,
	"policy_digest" text,
	CONSTRAINT "work_execution_check_purpose" CHECK ("work_execution"."purpose" IN ('check', 'review', 'implement')),
	CONSTRAINT "work_execution_check_head" CHECK ("work_execution"."purpose" = 'implement' OR ("work_execution"."head" IS NOT NULL AND "work_execution"."policy_digest" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "runner_work" ADD COLUMN "execution_id" text;--> statement-breakpoint
ALTER TABLE "work_execution" ADD CONSTRAINT "work_execution_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_execution" ADD CONSTRAINT "work_execution_item_id_work_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_execution_item" ON "work_execution" USING btree ("item_id");--> statement-breakpoint
ALTER TABLE "runner_work" ADD CONSTRAINT "runner_work_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_work_execution" ON "runner_work" USING btree ("execution_id");