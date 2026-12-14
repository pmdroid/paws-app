CREATE TABLE "issue_vm_provider_hold" (
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"status" integer NOT NULL,
	"message" text NOT NULL,
	"since" bigint NOT NULL,
	"until" bigint NOT NULL,
	CONSTRAINT "issue_vm_provider_hold_workspace_id_provider_pk" PRIMARY KEY("workspace_id","provider")
);
--> statement-breakpoint
ALTER TABLE "issue_vm_provider_hold" ADD CONSTRAINT "issue_vm_provider_hold_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;