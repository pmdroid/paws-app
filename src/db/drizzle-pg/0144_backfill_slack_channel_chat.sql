-- Copy channel-chat answers Slack confirmed before slack_message existed, with their questions.
-- Only sent `chat` outbox rows whose channel binding (slack.channel:<workspaceId>) still names
-- the same team, channel, install generation and policy revision they were sent under: the
-- whole channel could see them. Replies to members, notices, task posts and DMs have another
-- payload kind and are never copied. A setting that is not JSON reads as no binding: each cast
-- runs in its own exception block, which works on every supported PostgreSQL version.
-- Backfilled rows take seq values at or below zero, so they sort before any recorded message.
CREATE TEMP TABLE slack_backfill_binding (workspace_id text NOT NULL, b jsonb NOT NULL);
--> statement-breakpoint
DO $$
DECLARE
  entry record;
BEGIN
  FOR entry IN SELECT key, value FROM setting WHERE key LIKE 'slack.channel:%' LOOP
    BEGIN
      INSERT INTO slack_backfill_binding
        VALUES (substr(entry.key, length('slack.channel:') + 1), entry.value::jsonb);
    EXCEPTION WHEN others THEN
      NULL;
    END;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TEMP TABLE slack_backfill_sent AS
SELECT o.id AS outbox_id, o.payload AS p, o.external_id, o.created_at,
  coalesce(o.sent_at, o.created_at) AS sent_at,
  'slack-chat-' || (o.payload->>'teamId') || '-' || (o.payload->>'channelId') || '-'
    || replace(o.payload->>'mentionTs', '.', '-') AS request_id
FROM outbox o
JOIN slack_backfill_binding binding ON binding.workspace_id = o.payload->>'workspaceId'
WHERE o.target = 'slack' AND o.op = 'chat.postMessage' AND o.status = 'sent'
  AND o.payload->>'kind' = 'chat'
  AND o.payload->'actor'->>'kind' = 'slack_channel'
  AND o.payload->'actor'->>'workspaceId' = o.payload->>'workspaceId'
  AND o.payload->'actor'->>'teamId' = o.payload->>'teamId'
  AND o.payload->'actor'->>'channelId' = o.payload->>'channelId'
  AND o.payload->'actor'->'generation' = o.payload->'generation'
  AND jsonb_typeof(o.payload->'actor'->'slackUserId') = 'string'
  AND jsonb_typeof(o.payload->'threadTs') = 'string'
  AND jsonb_typeof(o.payload->'generation') = 'number'
  AND binding.b->>'teamId' = o.payload->>'teamId'
  AND binding.b->>'channelId' = o.payload->>'channelId'
  AND binding.b->'generation' = o.payload->'generation'
  AND coalesce(binding.b->'revision', '0'::jsonb) = o.payload->'actor'->'policyRevision'
  AND o.payload->>'mentionTs' ~ '^\d{9,12}\.\d{6}$'
  AND jsonb_typeof(o.payload->'question') = 'string'
  AND jsonb_typeof(o.payload->'text') = 'string'
  AND NOT EXISTS (SELECT 1 FROM slack_message m WHERE m.outbox_id = o.id);
--> statement-breakpoint
-- A thread answered before conversations were recorded for channel chat has no row yet: start
-- one from its earliest sent answer, as the first mention in that thread would have.
INSERT INTO slack_conversation (id, workspace_id, team_id, install_generation, channel_id,
  thread_ts, started_by_slack_user_id, started_event_id, reply_channel_id, reply_thread_ts,
  created_at, updated_at)
SELECT DISTINCT ON (p->>'workspaceId', p->>'teamId', p->>'channelId', p->>'threadTs',
    p->>'generation')
  'slack-backfill-conversation-' || outbox_id, p->>'workspaceId', p->>'teamId',
  (p->>'generation')::bigint, p->>'channelId', p->>'threadTs', p->'actor'->>'slackUserId',
  'slack-backfill-' || outbox_id, p->>'channelId', p->>'threadTs', created_at, created_at
FROM slack_backfill_sent
ORDER BY p->>'workspaceId', p->>'teamId', p->>'channelId', p->>'threadTs', p->>'generation',
  outbox_id
ON CONFLICT DO NOTHING;
--> statement-breakpoint
WITH ordered AS (
  SELECT sent.*, c.id AS conversation_id,
    row_number() OVER (
      PARTITION BY c.id ORDER BY (p->>'mentionTs')::numeric DESC, outbox_id DESC
    ) AS back
  FROM slack_backfill_sent sent
  JOIN slack_conversation c ON c.workspace_id = p->>'workspaceId'
    AND c.team_id = p->>'teamId'
    AND c.channel_id = p->>'channelId'
    AND c.thread_ts = p->>'threadTs'
    AND c.install_generation::text = p->>'generation'
  WHERE NOT EXISTS (
    SELECT 1 FROM slack_message m WHERE m.kind = 'question' AND m.request_id = sent.request_id
  )
),
questions AS (
  INSERT INTO slack_message (id, conversation_id, workspace_id, seq, kind, actor_kind,
    slack_user_id, ts, request_id, state, text, created_at, updated_at)
  SELECT 'slack-backfill-question-' || outbox_id, conversation_id, p->>'workspaceId',
    1 - 2 * back, 'question', 'slack_channel', p->'actor'->>'slackUserId', p->>'mentionTs',
    request_id, 'answered', p->>'question', created_at, created_at
  FROM ordered
  ON CONFLICT DO NOTHING
  RETURNING id, request_id
)
INSERT INTO slack_message (id, conversation_id, workspace_id, seq, kind, actor_kind,
  slack_user_id, ts, outbox_id, request_id, reply_to, state, text, created_at, updated_at)
SELECT 'slack-backfill-answer-' || outbox_id, conversation_id, p->>'workspaceId',
  2 - 2 * back, 'answer', 'paws', p->'actor'->>'slackUserId',
  CASE WHEN external_id ~ '^\d{9,12}\.\d{6}$' THEN external_id END, outbox_id, request_id,
  questions.id, 'confirmed', p->>'text', sent_at, sent_at
FROM ordered
JOIN questions USING (request_id)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP TABLE slack_backfill_sent;
--> statement-breakpoint
DROP TABLE slack_backfill_binding;
