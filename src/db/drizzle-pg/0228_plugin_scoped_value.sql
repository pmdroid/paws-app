CREATE TABLE "plugin_scoped_value" (
	"workspace_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"values" jsonb NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "plugin_scoped_value_pk" PRIMARY KEY("workspace_id","plugin_id","scope","scope_id"),
	CONSTRAINT "plugin_scoped_value_scope" CHECK (scope IN ('member','repository')),
	CONSTRAINT "plugin_scoped_value_revision" CHECK (revision > 0)
);
--> statement-breakpoint
ALTER TABLE "plugin_scoped_value" ADD CONSTRAINT "plugin_scoped_value_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;