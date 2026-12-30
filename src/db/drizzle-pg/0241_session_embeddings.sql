ALTER TABLE "session_passage" ADD COLUMN "embedding" real[];--> statement-breakpoint
ALTER TABLE "session_passage" ADD COLUMN "embedding_profile" text;--> statement-breakpoint
ALTER TABLE "session_passage" ADD COLUMN "embed_after" bigint DEFAULT 0 NOT NULL;