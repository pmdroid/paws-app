CREATE TABLE "work_template" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"brief" text NOT NULL,
	"acceptance_criteria" text,
	"repository" text,
	"mode" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "work_template_mode" CHECK (mode IN ('code', 'answer', 'artifact', 'plan'))
);
--> statement-breakpoint
ALTER TABLE "work_template" ADD CONSTRAINT "work_template_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_template" ADD CONSTRAINT "work_template_user_id_workspace_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_template_owner" ON "work_template" USING btree ("workspace_id","user_id");