CREATE TABLE "linear_delivery_route" (
	"dedupe_key" text PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"workspace_id" text,
	"session_id" text,
	"claimed_at" bigint NOT NULL,
	CONSTRAINT "linear_delivery_route_path" CHECK (path IN ('builtin', 'plugin'))
);
--> statement-breakpoint
CREATE TABLE "linear_plugin_path" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"changed_by" text,
	"changed_at" bigint NOT NULL,
	CONSTRAINT "linear_plugin_path_mode" CHECK (mode IN ('builtin', 'watch', 'plugin'))
);
--> statement-breakpoint
CREATE TABLE "linear_watch_record" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text,
	"dedupe_key" text NOT NULL,
	"delivery_id" text,
	"received_at" bigint NOT NULL,
	"builtin" text NOT NULL,
	"plugin" text NOT NULL,
	"matches" boolean NOT NULL,
	"differences" text NOT NULL,
	CONSTRAINT "linear_watch_record_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
ALTER TABLE "linear_plugin_path" ADD CONSTRAINT "linear_plugin_path_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "linear_delivery_route_session" ON "linear_delivery_route" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "linear_delivery_route_claimed" ON "linear_delivery_route" USING btree ("claimed_at");--> statement-breakpoint
CREATE INDEX "linear_watch_record_workspace" ON "linear_watch_record" USING btree ("workspace_id","received_at");