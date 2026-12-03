CREATE TABLE "repository_rule_setting" (
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"mode" text NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by" text,
	CONSTRAINT "repository_rule_setting_workspace_id_repository_pk" PRIMARY KEY("workspace_id","repository"),
	CONSTRAINT "repository_rule_setting_check_1" CHECK (mode IN ('shadow','enforce'))
);
