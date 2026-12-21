-- Work bound to a Linear agent session uses that session's id as its Paws session id, so its
-- questions resolve from either side. A writer that leaves session_id out, such as an older
-- process still running beside this one, gets the same value Paws would have chosen.
CREATE FUNCTION work_item_paws_session() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.session_key IS NOT NULL THEN
    NEW.session_id := NEW.session_key;
  ELSIF NEW.session_id IS NULL THEN
    NEW.session_id := NEW.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_item_paws_session_on_insert BEFORE INSERT ON work_item
FOR EACH ROW EXECUTE FUNCTION work_item_paws_session();
--> statement-breakpoint
CREATE TRIGGER work_item_paws_session_on_bind BEFORE UPDATE OF session_key ON work_item
FOR EACH ROW WHEN (NEW.session_key IS NOT NULL AND NEW.session_key IS DISTINCT FROM OLD.session_key)
EXECUTE FUNCTION work_item_paws_session();
--> statement-breakpoint
-- The pairing holds for every writer, including a session that sets session_replication_role
-- to replica, which skips ordinary triggers.
ALTER TABLE work_item ENABLE ALWAYS TRIGGER work_item_paws_session_on_insert;
--> statement-breakpoint
ALTER TABLE work_item ENABLE ALWAYS TRIGGER work_item_paws_session_on_bind;
