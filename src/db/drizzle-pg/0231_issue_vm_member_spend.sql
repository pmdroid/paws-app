CREATE TABLE "issue_vm_member_spend" (
	"workspace_id" text NOT NULL,
	"member_user_id" text NOT NULL,
	"monthly_limit_usd" double precision NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "issue_vm_member_spend_workspace_id_member_user_id_pk" PRIMARY KEY("workspace_id","member_user_id")
);
--> statement-breakpoint
ALTER TABLE "issue_vm_member_spend" ADD CONSTRAINT "issue_vm_member_spend_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_vm_member_spend" ADD CONSTRAINT "issue_vm_member_spend_member_user_id_workspace_user_id_fk" FOREIGN KEY ("member_user_id") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;