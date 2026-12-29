ALTER TABLE "runner" ADD COLUMN "sign_ins_left" jsonb;--> statement-breakpoint
ALTER TABLE "runner" ADD COLUMN "sign_ins_at" bigint;--> statement-breakpoint
ALTER TABLE "issue_vm" DROP COLUMN "sleep_refusal";--> statement-breakpoint
ALTER TABLE "issue_vm" DROP COLUMN "sleep_refused_at";