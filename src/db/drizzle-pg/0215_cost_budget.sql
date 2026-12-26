CREATE TABLE "cost_budget" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"monthly_micros" bigint,
	"updated_by" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_budget_level" (
	"workspace_id" text NOT NULL,
	"month" text NOT NULL,
	"level" integer NOT NULL,
	"raised_at" bigint NOT NULL,
	"reached" boolean NOT NULL,
	"detail" text NOT NULL,
	CONSTRAINT "cost_budget_level_workspace_id_month_level_pk" PRIMARY KEY("workspace_id","month","level")
);
--> statement-breakpoint
ALTER TABLE "cost_budget" ADD CONSTRAINT "cost_budget_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_budget" ADD CONSTRAINT "cost_budget_updated_by_workspace_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_budget_level" ADD CONSTRAINT "cost_budget_level_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;