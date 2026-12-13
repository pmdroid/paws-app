ALTER TABLE "connection" DROP CONSTRAINT "connection_identity_kind";--> statement-breakpoint
ALTER TABLE "connection" DROP CONSTRAINT "connection_secret_source";--> statement-breakpoint
ALTER TABLE "connection" DROP CONSTRAINT "connection_reference_shared";--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_workload_identity" CHECK ((identity_kind = 'workload_identity') = (secret_source = 'aws'));--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_identity_kind" CHECK (identity_kind IN ('provider_key','app_installation','personal_grant','workload_identity'));--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_secret_source" CHECK (secret_source IN ('sealed','linear','slack','github','aws'));--> statement-breakpoint
ALTER TABLE "connection" ADD CONSTRAINT "connection_reference_shared" CHECK (secret_source = 'sealed' OR identity_kind = 'app_installation' OR identity_kind = 'workload_identity');