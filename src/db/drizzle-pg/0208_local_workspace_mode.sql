CREATE TABLE "workspace_mode" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"mode" text NOT NULL,
	CONSTRAINT "workspace_mode_one_row" CHECK (id = 1),
	CONSTRAINT "workspace_mode_value" CHECK (mode IN ('local','connected'))
);
--> statement-breakpoint
ALTER TABLE "workspace_member" DROP CONSTRAINT "workspace_member_check_2";--> statement-breakpoint
ALTER TABLE "workspace_user" DROP CONSTRAINT "workspace_user_sign_in";--> statement-breakpoint
ALTER TABLE "workspace_user" ADD COLUMN "local_owner" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_user_one_local_owner" ON "workspace_user" USING btree ("local_owner") WHERE local_owner = 1;--> statement-breakpoint
ALTER TABLE "workspace_member" ADD CONSTRAINT "workspace_member_check_2" CHECK (source IN ('linear','manual','invite','local'));--> statement-breakpoint
ALTER TABLE "workspace_user" ADD CONSTRAINT "workspace_user_local_owner" CHECK (local_owner IN (0,1));--> statement-breakpoint
ALTER TABLE "workspace_user" ADD CONSTRAINT "workspace_user_sign_in" CHECK (linear_user_id IS NOT NULL OR github_id IS NOT NULL OR local_owner = 1);--> statement-breakpoint
CREATE FUNCTION workspace_mode_one_way() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id = OLD.id AND (NEW.mode = OLD.mode OR NEW.mode = 'connected') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The mode of this Paws can only change from local to connected.';
END $$;
--> statement-breakpoint
CREATE TRIGGER workspace_mode_one_way BEFORE UPDATE OR DELETE ON workspace_mode
FOR EACH ROW EXECUTE FUNCTION workspace_mode_one_way();
--> statement-breakpoint
-- A Paws that people already signed in to stays connected. Any of these rows is a trace of that.
INSERT INTO workspace_mode (id, mode)
SELECT 1, 'connected'
WHERE EXISTS (SELECT 1 FROM workspace)
   OR EXISTS (SELECT 1 FROM workspace_invite)
   OR EXISTS (SELECT 1 FROM workspace_github_connection)
   OR EXISTS (SELECT 1 FROM issue_source_install)
   OR EXISTS (SELECT 1 FROM linear_installation_permission)
   OR EXISTS (SELECT 1 FROM workspace_user WHERE linear_user_id IS NOT NULL OR github_id IS NOT NULL);
