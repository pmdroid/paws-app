CREATE TABLE "infra_cost" (
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"provider" text,
	"item_id" text,
	"owner_user_id" text,
	"linear_project_id" text,
	"linear_project_name" text,
	"repository" text,
	"seconds" bigint NOT NULL,
	"amount_micros" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	CONSTRAINT "infra_cost_day_kind_source_id_item_id_unique" UNIQUE("day","kind","source_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "infra_cost_day" (
	"day" date PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_price" (
	"runner_id" text PRIMARY KEY NOT NULL,
	"monthly_micros" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by" text
);
--> statement-breakpoint
ALTER TABLE "infra_cost" ADD CONSTRAINT "infra_cost_day_infra_cost_day_day_fk" FOREIGN KEY ("day") REFERENCES "public"."infra_cost_day"("day") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_price" ADD CONSTRAINT "runner_price_runner_id_runner_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runner"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_price" ADD CONSTRAINT "runner_price_updated_by_workspace_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "infra_cost_unused" ON "infra_cost" USING btree ("day","kind","source_id") WHERE "infra_cost"."item_id" IS NULL;