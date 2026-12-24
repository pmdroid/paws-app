CREATE TABLE "issue_source_budget" (
	"install_id" text NOT NULL,
	"name" text NOT NULL,
	"window_start" bigint NOT NULL,
	"spent" integer NOT NULL,
	CONSTRAINT "issue_source_budget_pk" PRIMARY KEY("install_id","name"),
	CONSTRAINT "issue_source_budget_spent" CHECK (spent >= 0)
);
--> statement-breakpoint
CREATE TABLE "issue_source_id" (
	"install_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"local_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "issue_source_id_pk" PRIMARY KEY("install_id","kind","external_id")
);
--> statement-breakpoint
CREATE TABLE "issue_source_install" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source" text NOT NULL,
	"instance" text NOT NULL,
	"state" text NOT NULL,
	"config" jsonb,
	"account_id" text,
	"account_name" text,
	"connect_state_hash" text,
	"connect_expires_at" bigint,
	"connected_by" text,
	"connected_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "issue_source_install_state" CHECK (state IN ('disconnected', 'connecting', 'connected')),
	CONSTRAINT "issue_source_install_account" CHECK (state <> 'connected' OR account_id IS NOT NULL),
	CONSTRAINT "issue_source_install_connecting" CHECK ((state = 'connecting') = (connect_state_hash IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "issue_source_state" (
	"install_id" text NOT NULL,
	"area" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "issue_source_state_pk" PRIMARY KEY("install_id","area","key"),
	CONSTRAINT "issue_source_state_area" CHECK (area IN ('cursor', 'value', 'secret'))
);
--> statement-breakpoint
CREATE TABLE "linked_identity" (
	"install_id" text NOT NULL,
	"external_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"linked_by" text NOT NULL,
	"linked_at" bigint NOT NULL,
	CONSTRAINT "linked_identity_pk" PRIMARY KEY("install_id","external_id"),
	CONSTRAINT "linked_identity_linked_by" CHECK (linked_by IN ('email', 'connect', 'plugin'))
);
--> statement-breakpoint
ALTER TABLE "issue_source_budget" ADD CONSTRAINT "issue_source_budget_install_id_issue_source_install_id_fk" FOREIGN KEY ("install_id") REFERENCES "public"."issue_source_install"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_source_id" ADD CONSTRAINT "issue_source_id_install_id_issue_source_install_id_fk" FOREIGN KEY ("install_id") REFERENCES "public"."issue_source_install"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_source_install" ADD CONSTRAINT "issue_source_install_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_source_install" ADD CONSTRAINT "issue_source_install_connected_by_workspace_user_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_source_state" ADD CONSTRAINT "issue_source_state_install_id_issue_source_install_id_fk" FOREIGN KEY ("install_id") REFERENCES "public"."issue_source_install"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linked_identity" ADD CONSTRAINT "linked_identity_install_id_issue_source_install_id_fk" FOREIGN KEY ("install_id") REFERENCES "public"."issue_source_install"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linked_identity" ADD CONSTRAINT "linked_identity_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_member"("workspace_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_source_id_local" ON "issue_source_id" USING btree ("install_id","kind","local_id");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_source_install_workspace_source" ON "issue_source_install" USING btree ("workspace_id","source");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_source_install_instance" ON "issue_source_install" USING btree ("instance");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_source_install_connect_state" ON "issue_source_install" USING btree ("connect_state_hash");--> statement-breakpoint
CREATE INDEX "linked_identity_member" ON "linked_identity" USING btree ("workspace_id","user_id");