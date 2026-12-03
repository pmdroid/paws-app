CREATE TABLE "runner_package_list" (
	"runner_id" text PRIMARY KEY NOT NULL,
	"packages" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_package_state" (
	"runner_id" text NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"version" text,
	"error" text,
	"reported_at" bigint NOT NULL,
	CONSTRAINT "runner_package_state_runner_id_name_pk" PRIMARY KEY("runner_id","name")
);
--> statement-breakpoint
ALTER TABLE "runner_package_list" ADD CONSTRAINT "runner_package_list_runner_id_runner_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runner"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_package_state" ADD CONSTRAINT "runner_package_state_runner_id_runner_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runner"("id") ON DELETE no action ON UPDATE no action;