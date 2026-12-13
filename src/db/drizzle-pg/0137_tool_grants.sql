CREATE TABLE "tool_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"destination" text NOT NULL,
	"team_id" text DEFAULT '' NOT NULL,
	"channel_id" text DEFAULT '' NOT NULL,
	"operation" text NOT NULL,
	"resource" text NOT NULL,
	"model_provider" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "tool_grant_destination" CHECK (destination IN ('slack_channel','planning','code')),
	CONSTRAINT "tool_grant_channel" CHECK ((destination = 'slack_channel') = (team_id <> '' AND channel_id <> ''))
);
--> statement-breakpoint
CREATE TABLE "tool_grant_audit" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"actor" text NOT NULL,
	"connection_id" text,
	"operation" text NOT NULL,
	"surface" text NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"request_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "tool_grant_audit_surface" CHECK (surface IN ('tool','publication','reuse')),
	CONSTRAINT "tool_grant_audit_decision" CHECK (decision IN ('allow','deny'))
);
--> statement-breakpoint
ALTER TABLE "tool_grant" ADD CONSTRAINT "tool_grant_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_grant" ADD CONSTRAINT "tool_grant_connection_id_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_grant_audit" ADD CONSTRAINT "tool_grant_audit_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tool_grant_unique" ON "tool_grant" USING btree ("workspace_id","connection_id","destination","team_id","channel_id","operation","resource","model_provider");--> statement-breakpoint
CREATE INDEX "tool_grant_audit_workspace" ON "tool_grant_audit" USING btree ("workspace_id","created_at");