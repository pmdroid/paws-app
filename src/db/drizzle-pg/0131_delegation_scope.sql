CREATE TABLE "delegation_scope" (
	"delegation_id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	CONSTRAINT "delegation_scope_check_1" CHECK (scope IN ('issue','children'))
);
