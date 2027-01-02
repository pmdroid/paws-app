CREATE TABLE "status_change" (
	"item_id" text PRIMARY KEY NOT NULL,
	"changed" bigint NOT NULL,
	"looked" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_sent" (
	"item_id" text NOT NULL,
	"place" text NOT NULL,
	"checksum" text,
	"urgent" text,
	"number" bigint DEFAULT 0 NOT NULL,
	"sent_at" bigint,
	"unclear" boolean DEFAULT false NOT NULL,
	CONSTRAINT "status_sent_item_id_place_pk" PRIMARY KEY("item_id","place")
);
--> statement-breakpoint
ALTER TABLE "session_mirror_event" DROP CONSTRAINT "session_mirror_event_kind";--> statement-breakpoint
CREATE INDEX "status_change_due" ON "status_change" USING btree ("item_id") WHERE changed > looked;--> statement-breakpoint
CREATE UNIQUE INDEX "session_mirror_event_status" ON "session_mirror_event" USING btree ("item_id") WHERE kind = 'status' AND delivered_at IS NULL;--> statement-breakpoint
ALTER TABLE "session_mirror_event" ADD CONSTRAINT "session_mirror_event_kind" CHECK (kind IN ('session_started', 'thought', 'action', 'response', 'error', 'plan', 'question_opened', 'question_answered', 'waiting_on_person', 'summary', 'session_ended', 'status'));--> statement-breakpoint
-- Invariant: One status replaces these three. What a place already has stays readable.
DELETE FROM session_mirror_event WHERE kind IN ('plan', 'summary', 'waiting_on_person') AND delivered_at IS NULL;
--> statement-breakpoint
-- Invariant: Raises the number of a piece of work once per transaction, and lets the next look come now.
-- Why: The look and not the write loses a deadlock here. The look over all open work finds what it missed.
CREATE FUNCTION status_changed(work text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  raised text := coalesce(current_setting('paws.status_changed', true), '');
  at bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
BEGIN
  IF work IS NULL OR position('|' || work || '|' IN raised) > 0 THEN RETURN; END IF;
  INSERT INTO status_change (item_id, changed) VALUES (work, 1)
  ON CONFLICT (item_id) DO UPDATE SET changed = status_change.changed + 1;
  PERFORM set_config('paws.status_changed', raised || '|' || work || '|', true);
  UPDATE job SET run_at = at WHERE id = (
    SELECT id FROM job WHERE job_key = 'status.look' AND status = 'pending' AND run_at > at
    FOR UPDATE SKIP LOCKED
  );
EXCEPTION WHEN deadlock_detected OR serialization_failure THEN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION status_source_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  work text;
BEGIN
  IF TG_TABLE_NAME = 'work_item' THEN
    PERFORM status_changed(NEW.id);
  ELSIF TG_TABLE_NAME IN ('workflow_run', 'question', 'wait_record', 'issue_vm') THEN
    PERFORM status_changed(coalesce(NEW.item_id, OLD.item_id));
  ELSIF TG_TABLE_NAME IN ('workflow_step', 'workflow_step_said') THEN
    PERFORM status_changed(item_id) FROM workflow_run WHERE id = coalesce(NEW.run_id, OLD.run_id);
  ELSE
    FOR work IN
      SELECT r.item_id FROM workflow_step s JOIN workflow_run r ON r.id = s.run_id WHERE s.execution_id = NEW.id
      UNION SELECT w.item_id FROM work_execution w WHERE w.execution_id = NEW.id
      UNION SELECT i.id FROM work_item i WHERE i.id = substr(NEW.key, strpos(NEW.key, ':') + 1)
    LOOP PERFORM status_changed(work); END LOOP;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Why: Deferred to the end of the transaction. Saving the words of a step holds its execution, and whoever holds the run waits for that
-- execution, so a number that was raised at once could stop both.
CREATE CONSTRAINT TRIGGER work_item_status_added AFTER INSERT ON work_item
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER work_item_status_changed AFTER UPDATE ON work_item
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.state, OLD.checkpoint, OLD.accepted_head, OLD.current_run_id) IS DISTINCT FROM
  (NEW.state, NEW.checkpoint, NEW.accepted_head, NEW.current_run_id)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_run_status_added AFTER INSERT ON workflow_run
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_run_status_changed AFTER UPDATE ON workflow_run
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.state, OLD.closed, OLD.ended_at, OLD.item_id) IS DISTINCT FROM (NEW.state, NEW.closed, NEW.ended_at, NEW.item_id)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_step_status_changed AFTER UPDATE ON workflow_step
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.state, OLD.execution_id, OLD.reason, OLD.setup_since) IS DISTINCT FROM
  (NEW.state, NEW.execution_id, NEW.reason, NEW.setup_since)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_step_said_status_added AFTER INSERT OR DELETE ON workflow_step_said
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_step_said_status_changed AFTER UPDATE ON workflow_step_said
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.execution_id, OLD.state, OLD.means, OLD.facts, OLD.line, OLD.outside, OLD.outside_file, OLD.who, OLD.until) IS DISTINCT FROM
  (NEW.execution_id, NEW.state, NEW.means, NEW.facts, NEW.line, NEW.outside, NEW.outside_file, NEW.who, NEW.until)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER execution_status_changed AFTER UPDATE ON execution
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.state, OLD.errors, OLD.starts, OLD.setup_since) IS DISTINCT FROM (NEW.state, NEW.errors, NEW.starts, NEW.setup_since)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER wait_record_status_added AFTER INSERT OR DELETE ON wait_record
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER wait_record_status_changed AFTER UPDATE ON wait_record
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.line, OLD.detail, OLD.deadline_at, OLD.question_id) IS DISTINCT FROM (NEW.line, NEW.detail, NEW.deadline_at, NEW.question_id)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER question_status_added AFTER INSERT ON question
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER question_status_changed AFTER UPDATE ON question
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.status, OLD.cancelled_at) IS DISTINCT FROM (NEW.status, NEW.cancelled_at)
) EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER issue_vm_status_added AFTER INSERT ON issue_vm
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION status_source_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER issue_vm_status_changed AFTER UPDATE ON issue_vm
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (
  (OLD.item_id, OLD.state, OLD.operation, OLD.provider_progress, OLD.provider_vm_id, OLD.runner_id, OLD.token_minted_at, OLD.packages_at, OLD.failure, OLD.deleted_at) IS DISTINCT FROM
  (NEW.item_id, NEW.state, NEW.operation, NEW.provider_progress, NEW.provider_vm_id, NEW.runner_id, NEW.token_minted_at, NEW.packages_at, NEW.failure, NEW.deleted_at)
) EXECUTE FUNCTION status_source_changed();
