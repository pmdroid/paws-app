UPDATE "agent_usage" SET "review" = true
WHERE EXISTS (
  SELECT 1 FROM "runner_command"
  WHERE "runner_command"."id" = "agent_usage"."command_id" AND "runner_command"."kind" = 'review'
) OR EXISTS (
  SELECT 1 FROM "runner_execution_usage"
  WHERE "runner_execution_usage"."command_id" = "agent_usage"."command_id" AND "runner_execution_usage"."role" = 'reviewer'
);
