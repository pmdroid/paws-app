CREATE TABLE "issue_vm_oversize" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"vcpus" double precision NOT NULL,
	"memory_gb" double precision NOT NULL,
	"disk_gb" double precision,
	"largest" text NOT NULL,
	"since" bigint NOT NULL,
	CONSTRAINT "issue_vm_oversize_workspace_id_repository_pk" PRIMARY KEY("workspace_id","repository")
);
--> statement-breakpoint
ALTER TABLE "issue_vm_oversize" ADD CONSTRAINT "issue_vm_oversize_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;