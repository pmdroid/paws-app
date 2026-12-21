DROP TABLE "storage_cleanup" CASCADE;--> statement-breakpoint
DROP TABLE "storage_cleanup_preview" CASCADE;--> statement-breakpoint
DELETE FROM "setting" WHERE "key" = 'storage.cleanup';