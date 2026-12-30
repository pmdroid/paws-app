CREATE TABLE "agent_list" (
	"sha256" text PRIMARY KEY NOT NULL,
	"list" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_vm" ADD COLUMN "agents_sha256" text;--> statement-breakpoint
ALTER TABLE "issue_vm" ADD CONSTRAINT "issue_vm_agents_sha256_agent_list_sha256_fk" FOREIGN KEY ("agents_sha256") REFERENCES "public"."agent_list"("sha256") ON DELETE no action ON UPDATE no action;