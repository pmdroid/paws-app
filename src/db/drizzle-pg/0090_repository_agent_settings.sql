CREATE TABLE "repository_agent_settings" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"allowed_agents" jsonb,
	"allowed_models" jsonb,
	"max_effort" jsonb,
	"reviewer" jsonb,
	CONSTRAINT "repository_agent_settings_workspace_id_repository_pk" PRIMARY KEY("workspace_id","repository")
);
