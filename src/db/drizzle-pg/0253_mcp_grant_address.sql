ALTER TABLE "mcp_grant" ADD COLUMN "address" text;--> statement-breakpoint
-- Every connection so far was made for Paws' own tools, which now answer at this address.
UPDATE "mcp_grant" SET "address" = '/requests/mcp-access';--> statement-breakpoint
ALTER TABLE "mcp_grant" ALTER COLUMN "address" SET NOT NULL;
