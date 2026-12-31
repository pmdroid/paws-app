ALTER TABLE "runner_helper" DROP CONSTRAINT "runner_helper_session";--> statement-breakpoint
ALTER TABLE "runner_helper" ALTER COLUMN "session_generation" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_vm" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_helper" ADD COLUMN "execution_id" text;--> statement-breakpoint
ALTER TABLE "issue_vm" ADD COLUMN "execution_id" text;--> statement-breakpoint
ALTER TABLE "workflow_team" ADD COLUMN "machines" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_team" ADD COLUMN "machines_by" text;--> statement-breakpoint
ALTER TABLE "runner_helper" ADD CONSTRAINT "runner_helper_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_vm" ADD CONSTRAINT "issue_vm_execution_id_execution_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."execution"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_team" ADD CONSTRAINT "workflow_team_machines_by_workspace_user_id_fk" FOREIGN KEY ("machines_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runner_helper_execution" ON "runner_helper" USING btree ("execution_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_vm_execution" ON "issue_vm" USING btree ("execution_id");--> statement-breakpoint
ALTER TABLE "runner_helper" ADD CONSTRAINT "runner_helper_generation" CHECK (session_id IS NULL OR session_generation IS NOT NULL);--> statement-breakpoint
ALTER TABLE "runner_helper" ADD CONSTRAINT "runner_helper_look" CHECK ((purpose IS NOT DISTINCT FROM 'look') = (execution_id IS NOT NULL));--> statement-breakpoint
ALTER TABLE "runner_helper" ADD CONSTRAINT "runner_helper_session" CHECK ((purpose IN ('slack_reply', 'repository_summary', 'probe_distill', 'probe_write', 'look')) = (session_id IS NULL));--> statement-breakpoint
ALTER TABLE "issue_vm" ADD CONSTRAINT "issue_vm_owner" CHECK (num_nonnulls(item_id, execution_id) = 1);--> statement-breakpoint
ALTER TABLE "workflow_team" ADD CONSTRAINT "workflow_team_machines" CHECK (machines IN ('off','ask','automatic'));--> statement-breakpoint
ALTER TABLE "workflow_team" ADD CONSTRAINT "workflow_team_machines_by" CHECK (machines = 'off' OR machines_by IS NOT NULL);