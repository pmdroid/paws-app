DELETE FROM agent_account_health WHERE kind = 'subscription' OR state = 'mismatched';
--> statement-breakpoint
DELETE FROM runner_agent WHERE status IN ('previous', 'waiting');
--> statement-breakpoint
UPDATE outbox SET delivery_kind = 'ordered' WHERE delivery_kind = 'status';
--> statement-breakpoint
UPDATE question SET kind = 'repository' WHERE kind IN ('plan-approval', 'runner-repository') AND (status = 'answered' OR cancelled_at IS NOT NULL);
--> statement-breakpoint
DO $$
DECLARE wanted record; word text; found bigint; problems text := '';
BEGIN
  FOR wanted IN
    SELECT * FROM (VALUES
      ('workflow_run', 'state', '{running,waiting,stopped,done,replaced}'),
      ('workflow_run', 'closed', '{stopped,replaced}'),
      ('workflow_step', 'state', '{open,ready,running,asking,done,skipped,failed,unclear}'),
      ('closeout_bypass_check', 'state', '{waiting,skipped,exhausted,unsupported,missing,stale,invalid,untrusted,failed,passed,independence}'),
      ('closeout_policy_outage', 'reason', '{no-answer,unreadable,folder}'),
      ('ci_rerun', 'source', '{automatic,agent,infrastructure}'),
      ('cost_export_run', 'status', '{running,ok,failed}'),
      ('cost_export_run', 'trigger', '{schedule,manual}'),
      ('infra_cost', 'kind', '{runner,issue_vm}'),
      ('infra_cost', 'currency', '{USD}'),
      ('issue_provider_event', 'outcome', '{handled,refused,stale,failed}'),
      ('issue_split', 'status', '{asked,approved,auto,rejected,edited}'),
      ('item_ci_run', 'kind', '{candidate,pull_request}'),
      ('item_ci_run', 'status', '{queued,in_progress,completed}'),
      ('mcp_write_request', 'state', '{planning,proposed,queued,running,paused,awaiting_input,recovering,verifying,failed,merge_queue,manual,completed,merged,cancelled}'),
      ('notebook_change', 'scope_kind', '{repository,project,channel,user}'),
      ('notebook_entry', 'scope_kind', '{repository,project,channel,user}'),
      ('notebook_mark', 'scope_kind', '{repository,project,channel,user}'),
      ('notebook_use', 'scope_kind', '{repository,project,channel,user}'),
      ('plugin_package', 'kind', '{stage,vm-provider,network,issue-provider,agent-provider,code-host,connected-app,language,exporter,agent-tool,secrets-provider,inference-provider,model-catalog,extension,event-source}'),
      ('plugin_package', 'source', '{npm,file,clone}'),
      ('question', 'kind', '{agent,clarification,repository,runner-wait,closeout-help,ci-help,time-limit,visual-review,github-auth,split,link,push-outage,policy-outage}'),
      ('run', 'kind', '{plan,implement,fix,rebase,review,recheck}'),
      ('runner_execution_usage', 'outcome', '{success,model_conflict,auth_required,quota_exhausted,heartbeat_lost,cancelled,timeout,error}'),
      ('wait_record', 'item_state', '{planning,proposed,queued,running,paused,awaiting_input,recovering,verifying,failed,merge_queue,manual,completed,merged,cancelled}'),
      ('wait_record', 'at_deadline', '{ask,retry,fail}'),
      ('work_item_event', 'from_state', '{planning,proposed,queued,running,paused,awaiting_input,recovering,verifying,failed,merge_queue,manual,completed,merged,cancelled}'),
      ('work_item_event', 'to_state', '{planning,proposed,queued,running,paused,awaiting_input,recovering,verifying,failed,merge_queue,manual,completed,merged,cancelled}'),
      ('agent_account_health', 'kind', '{quota,auth,provider,model,runner}'),
      ('agent_account_health', 'state', '{ok,low,exhausted,auth_required,restricted,unsupported_model,runner_fault}'),
      ('outbox', 'delivery_kind', '{ordered,progress,critical,terminal,stop}'),
      ('runner_agent', 'status', '{current,installing,failed}'),
      ('outbox', 'about', '{opened,announced,ready,merged,closed,failed,limit,stopped,disk_full,comments_waiting,answer,kept}'),
      ('session_activity', 'about', '{opened,announced,ready,merged,closed,failed,limit,stopped,disk_full,comments_waiting}'),
      ('session_activity', 'author', '{person,person_message,agent}')
    ) AS list (tab, col, words)
  LOOP
    FOR word, found IN EXECUTE format(
      'SELECT %1$I, count(*) FROM %2$I WHERE NOT (%1$I = ANY ($1)) GROUP BY 1 ORDER BY 1',
      wanted.col, wanted.tab) USING wanted.words::text[]
    LOOP
      problems := problems || format(E'\n%s.%s has %s rows with %L', wanted.tab, wanted.col, found, word);
    END LOOP;
  END LOOP;
  IF problems <> '' THEN
    RAISE EXCEPTION 'This update needs rows that hold only known words:%', problems;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "runner_agent" DROP CONSTRAINT "runner_agent_check_1";--> statement-breakpoint
ALTER TABLE "outbox" DROP CONSTRAINT "outbox_check_4";--> statement-breakpoint
ALTER TABLE "agent_account_health" DROP CONSTRAINT "agent_account_health_check_1";--> statement-breakpoint
ALTER TABLE "agent_account_health" DROP CONSTRAINT "agent_account_health_check_6";--> statement-breakpoint
ALTER TABLE "item_ci_run" ADD CONSTRAINT "item_ci_run_kind" CHECK ("item_ci_run"."kind" IN ('candidate', 'pull_request'));--> statement-breakpoint
ALTER TABLE "item_ci_run" ADD CONSTRAINT "item_ci_run_status" CHECK ("item_ci_run"."status" IN ('queued', 'in_progress', 'completed'));--> statement-breakpoint
ALTER TABLE "run" ADD CONSTRAINT "run_kind" CHECK ("run"."kind" IN ('plan', 'implement', 'fix', 'rebase', 'review', 'recheck'));--> statement-breakpoint
ALTER TABLE "wait_record" ADD CONSTRAINT "wait_record_item_state" CHECK ("wait_record"."item_state" IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled'));--> statement-breakpoint
ALTER TABLE "wait_record" ADD CONSTRAINT "wait_record_at_deadline" CHECK ("wait_record"."at_deadline" IN ('ask', 'retry', 'fail'));--> statement-breakpoint
ALTER TABLE "work_item_event" ADD CONSTRAINT "work_item_event_from_state" CHECK ("work_item_event"."from_state" IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled'));--> statement-breakpoint
ALTER TABLE "work_item_event" ADD CONSTRAINT "work_item_event_to_state" CHECK ("work_item_event"."to_state" IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled'));--> statement-breakpoint
ALTER TABLE "ci_rerun" ADD CONSTRAINT "ci_rerun_source" CHECK ("ci_rerun"."source" IN ('automatic', 'agent', 'infrastructure'));--> statement-breakpoint
ALTER TABLE "closeout_bypass_check" ADD CONSTRAINT "closeout_bypass_check_state" CHECK ("closeout_bypass_check"."state" IN ('waiting', 'skipped', 'exhausted', 'unsupported', 'missing', 'stale', 'invalid', 'untrusted', 'failed', 'passed', 'independence'));--> statement-breakpoint
ALTER TABLE "closeout_policy_outage" ADD CONSTRAINT "closeout_policy_outage_reason" CHECK ("closeout_policy_outage"."reason" IN ('no-answer', 'unreadable', 'folder'));--> statement-breakpoint
ALTER TABLE "runner_agent" ADD CONSTRAINT "runner_agent_check_1" CHECK (status IN ('current','installing','failed'));--> statement-breakpoint
ALTER TABLE "runner_execution_usage" ADD CONSTRAINT "runner_execution_usage_outcome" CHECK ("runner_execution_usage"."outcome" IN ('success', 'model_conflict', 'auth_required', 'quota_exhausted', 'heartbeat_lost', 'cancelled', 'timeout', 'error'));--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_about" CHECK (about IN ('opened','announced','ready','merged','closed','failed','limit','stopped','disk_full','comments_waiting','answer','kept'));--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_check_4" CHECK (delivery_kind IN ('ordered', 'progress', 'critical', 'terminal', 'stop'));--> statement-breakpoint
ALTER TABLE "question" ADD CONSTRAINT "question_kind" CHECK ("question"."kind" IN ('agent', 'clarification', 'repository', 'runner-wait', 'closeout-help', 'ci-help', 'time-limit', 'visual-review', 'github-auth', 'split', 'link', 'push-outage', 'policy-outage'));--> statement-breakpoint
ALTER TABLE "agent_account_health" ADD CONSTRAINT "agent_account_health_check_1" CHECK (kind IN ('quota','auth','provider','model','runner'));--> statement-breakpoint
ALTER TABLE "agent_account_health" ADD CONSTRAINT "agent_account_health_check_6" CHECK (state IN ('ok','low','exhausted','auth_required','restricted','unsupported_model','runner_fault'));--> statement-breakpoint
ALTER TABLE "notebook_change" ADD CONSTRAINT "notebook_change_scope_kind" CHECK ("notebook_change"."scope_kind" IN ('repository', 'project', 'channel', 'user'));--> statement-breakpoint
ALTER TABLE "notebook_entry" ADD CONSTRAINT "notebook_entry_scope_kind" CHECK ("notebook_entry"."scope_kind" IN ('repository', 'project', 'channel', 'user'));--> statement-breakpoint
ALTER TABLE "notebook_mark" ADD CONSTRAINT "notebook_mark_scope_kind" CHECK ("notebook_mark"."scope_kind" IN ('repository', 'project', 'channel', 'user'));--> statement-breakpoint
ALTER TABLE "notebook_use" ADD CONSTRAINT "notebook_use_scope_kind" CHECK ("notebook_use"."scope_kind" IN ('repository', 'project', 'channel', 'user'));--> statement-breakpoint
ALTER TABLE "issue_split" ADD CONSTRAINT "issue_split_status" CHECK ("issue_split"."status" IN ('asked', 'approved', 'auto', 'rejected', 'edited'));--> statement-breakpoint
ALTER TABLE "infra_cost" ADD CONSTRAINT "infra_cost_kind" CHECK ("infra_cost"."kind" IN ('runner', 'issue_vm'));--> statement-breakpoint
ALTER TABLE "infra_cost" ADD CONSTRAINT "infra_cost_currency" CHECK ("infra_cost"."currency" IN ('USD'));--> statement-breakpoint
ALTER TABLE "cost_export_run" ADD CONSTRAINT "cost_export_run_trigger" CHECK ("cost_export_run"."trigger" IN ('schedule', 'manual'));--> statement-breakpoint
ALTER TABLE "cost_export_run" ADD CONSTRAINT "cost_export_run_status" CHECK ("cost_export_run"."status" IN ('running', 'ok', 'failed'));--> statement-breakpoint
ALTER TABLE "issue_provider_event" ADD CONSTRAINT "issue_provider_event_outcome" CHECK ("issue_provider_event"."outcome" IN ('handled', 'refused', 'stale', 'failed'));--> statement-breakpoint
ALTER TABLE "mcp_write_request" ADD CONSTRAINT "mcp_write_request_state" CHECK ("mcp_write_request"."state" IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled'));--> statement-breakpoint
ALTER TABLE "session_activity" ADD CONSTRAINT "session_activity_about" CHECK (about IN ('opened','announced','ready','merged','closed','failed','limit','stopped','disk_full','comments_waiting'));--> statement-breakpoint
ALTER TABLE "session_activity" ADD CONSTRAINT "session_activity_author" CHECK (author IN ('person','person_message','agent'));--> statement-breakpoint
ALTER TABLE "plugin_package" ADD CONSTRAINT "plugin_package_kind" CHECK ("plugin_package"."kind" IN ('stage', 'vm-provider', 'network', 'issue-provider', 'agent-provider', 'code-host', 'connected-app', 'language', 'exporter', 'agent-tool', 'secrets-provider', 'inference-provider', 'model-catalog', 'extension', 'event-source'));--> statement-breakpoint
ALTER TABLE "plugin_package" ADD CONSTRAINT "plugin_package_source" CHECK ("plugin_package"."source" IN ('npm', 'file', 'clone'));--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_closed" CHECK ("workflow_run"."closed" IN ('stopped', 'replaced'));--> statement-breakpoint
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_state" CHECK ("workflow_run"."state" IN ('running', 'waiting', 'stopped', 'done', 'replaced'));--> statement-breakpoint
ALTER TABLE "workflow_step" ADD CONSTRAINT "workflow_step_state" CHECK ("workflow_step"."state" IN ('open', 'ready', 'running', 'asking', 'done', 'skipped', 'failed', 'unclear'));