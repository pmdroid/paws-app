CREATE TABLE "workflow_step_said" (
	"run_id" text NOT NULL,
	"step" text NOT NULL,
	"execution_id" text NOT NULL,
	"state" text NOT NULL,
	"means" text NOT NULL,
	"facts" jsonb NOT NULL,
	"line" text NOT NULL,
	"detail" text,
	"outside" text,
	"outside_file" text,
	"who" text,
	"act" text,
	"until" bigint,
	"since" bigint NOT NULL,
	"said_at" bigint NOT NULL,
	CONSTRAINT "workflow_step_said_run_id_step_pk" PRIMARY KEY("run_id","step"),
	CONSTRAINT "workflow_step_said_means" CHECK ("workflow_step_said"."means" IN ('working', 'waiting', 'result', 'person', 'problem')),
	CONSTRAINT "workflow_step_said_who" CHECK ("workflow_step_said"."who" IN ('starter', 'team', 'admin', 'outside')),
	CONSTRAINT "workflow_step_said_act" CHECK ("workflow_step_said"."act" IN ('plugin-settings', 'connections', 'open-run'))
);
--> statement-breakpoint
ALTER TABLE "workflow_step" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "workflow_step" ADD COLUMN "words" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_step_said" ADD CONSTRAINT "workflow_step_said_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_step_said" ADD CONSTRAINT "workflow_step_said_run_id_step_workflow_step_run_id_name_fk" FOREIGN KEY ("run_id","step") REFERENCES "public"."workflow_step"("run_id","name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_step_said_execution" ON "workflow_step_said" USING btree ("execution_id");