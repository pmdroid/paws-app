CREATE TABLE "linear_artifact_upload" (
	"artifact_id" text PRIMARY KEY NOT NULL,
	"asset_url" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"prepared_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linear_artifact_upload_grant" (
	"artifact_id" text PRIMARY KEY NOT NULL,
	"sealed" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "linear_artifact" ADD COLUMN "object_key" text;--> statement-breakpoint
ALTER TABLE "linear_artifact_upload" ADD CONSTRAINT "linear_artifact_upload_artifact_id_linear_artifact_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."linear_artifact"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_artifact_upload_grant" ADD CONSTRAINT "linear_artifact_upload_grant_artifact_id_linear_artifact_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."linear_artifact"("id") ON DELETE cascade ON UPDATE no action;