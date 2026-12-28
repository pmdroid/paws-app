ALTER TABLE "runner" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "runner" ADD CONSTRAINT "runner_token_hash_unique" UNIQUE("token_hash");