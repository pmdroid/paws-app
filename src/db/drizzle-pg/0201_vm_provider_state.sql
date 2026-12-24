ALTER TABLE "member_vm" DROP CONSTRAINT "member_vm_check_7";--> statement-breakpoint
ALTER TABLE "issue_vm" DROP CONSTRAINT "issue_vm_provider";--> statement-breakpoint
ALTER TABLE "vm_provider_check" DROP CONSTRAINT "vm_provider_check_name";--> statement-breakpoint
ALTER TABLE "member_vm" ADD COLUMN "provider_state" jsonb;--> statement-breakpoint
ALTER TABLE "issue_vm" ADD COLUMN "provider_state" jsonb;--> statement-breakpoint
ALTER TABLE "issue_vm_spend" ADD COLUMN "snapshots" jsonb DEFAULT '{}'::jsonb NOT NULL;