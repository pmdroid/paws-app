CREATE TABLE "repository_vm_setting" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"max_cpus" double precision,
	"max_memory_gb" double precision,
	"pinned_cpus" double precision,
	"pinned_memory_gb" double precision,
	"approved_packages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by" text,
	CONSTRAINT "repository_vm_setting_workspace_id_repository_pk" PRIMARY KEY("workspace_id","repository")
);
