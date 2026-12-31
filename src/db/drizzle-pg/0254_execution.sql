CREATE TABLE "execution" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"team" text,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"number" integer NOT NULL,
	"input" jsonb NOT NULL,
	"changes" boolean NOT NULL,
	"allowed_by" text,
	"limit_ms" bigint NOT NULL,
	"deadline_at" bigint,
	"dispatch_id" text,
	"state" text NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"lost" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"reason" text,
	"usage" jsonb,
	"created_at" bigint NOT NULL,
	"ended_at" bigint,
	CONSTRAINT "execution_number" UNIQUE("workspace_id","key","number"),
	CONSTRAINT "execution_check_number" CHECK ("execution"."number" > 0),
	CONSTRAINT "execution_check_limit" CHECK ("execution"."limit_ms" > 0),
	CONSTRAINT "execution_check_state" CHECK ("execution"."state" IN ('waiting', 'working', 'away', 'done', 'failed', 'cancelled', 'unclear')),
	CONSTRAINT "execution_check_away" CHECK ("execution"."state" <> 'away' OR ("execution"."dispatch_id" IS NOT NULL AND "execution"."deadline_at" IS NOT NULL)),
	CONSTRAINT "execution_check_ended" CHECK (("execution"."ended_at" IS NULL) = ("execution"."state" IN ('waiting', 'working', 'away')))
);
--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution" ADD CONSTRAINT "execution_allowed_by_workspace_user_id_fk" FOREIGN KEY ("allowed_by") REFERENCES "public"."workspace_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_open" ON "execution" USING btree ("workspace_id","key") WHERE "execution"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_unfinished" ON "execution" USING btree ("id") WHERE "execution"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_ended" ON "execution" USING btree ("ended_at");