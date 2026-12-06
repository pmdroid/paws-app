ALTER TABLE "issue_vm" ADD COLUMN "provisioned_size" jsonb;--> statement-breakpoint
ALTER TABLE "issue_vm_spend" DROP COLUMN "exe_dev_hourly_usd";--> statement-breakpoint
ALTER TABLE "issue_vm_spend" DROP COLUMN "boat_hourly_usd";--> statement-breakpoint
ALTER TABLE "issue_vm_spend" DROP COLUMN "instabox_hourly_usd";