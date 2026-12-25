CREATE TABLE "plugin_package" (
	"package" text NOT NULL,
	"version" text NOT NULL,
	"kind" text NOT NULL,
	"plugin_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"integrity" text NOT NULL,
	"sha256" text NOT NULL,
	"code" "bytea" NOT NULL,
	"installed_by" text NOT NULL,
	"installed_at" bigint NOT NULL,
	CONSTRAINT "plugin_package_package_version_pk" PRIMARY KEY("package","version")
);
--> statement-breakpoint
CREATE INDEX "plugin_package_plugin" ON "plugin_package" USING btree ("kind","plugin_id");