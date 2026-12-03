CREATE TABLE "closeout_check_hold" (
	"repository" text NOT NULL,
	"check_id" text NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"line" text,
	"context" text,
	"probe_job_id" bigint,
	"probe_at" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "closeout_check_hold_repository_check_id_pk" PRIMARY KEY("repository","check_id")
);
