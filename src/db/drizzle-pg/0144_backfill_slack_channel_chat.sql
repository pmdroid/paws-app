-- Copy channel-chat answers Slack confirmed before slack_message existed, with their questions.
-- Only sent `chat` outbox rows whose channel binding (slack.channel:<workspaceId>) still names
-- the same team, channel, install generation and policy revision they were sent under: the
-- whole channel could see them. Replies to members, notices, task posts and DMs have another
-- payload kind and are never copied. A setting that is not JSON reads as no binding.
-- Backfilled rows take seq values at or below zero, so they sort before any recorded message.
WITH binding AS (
  SELECT substr(key, length('slack.channel:') + 1) AS workspace_id,
    CASE WHEN pg_input_is_valid(value, 'jsonb') THEN value::jsonb END AS b
  FROM setting
  WHERE key LIKE 'slack.channel:%'
),
sent AS (
  SELECT o.id AS outbox_id, o.payload AS p, o.external_id, o.created_at,
    coalesce(o.sent_at, o.created_at) AS sent_at, c.id AS conversation_id,
    'slack-chat-' || (o.payload->>'teamId') || '-' || (o.payload->>'channelId') || '-'
      || replace(o.payload->>'mentionTs', '.', '-') AS request_id
  FROM outbox o
  JOIN binding ON binding.workspace_id = o.payload->>'workspaceId'
  JOIN slack_conversation c ON c.workspace_id = o.payload->>'workspaceId'
    AND c.team_id = o.payload->>'teamId'
    AND c.channel_id = o.payload->>'channelId'
    AND c.thread_ts = o.payload->>'threadTs'
    AND c.install_generation::text = o.payload->>'generation'
  WHERE o.target = 'slack' AND o.op = 'chat.postMessage' AND o.status = 'sent'
    AND o.payload->>'kind' = 'chat'
    AND o.payload->'actor'->>'kind' = 'slack_channel'
    AND o.payload->'actor'->>'workspaceId' = o.payload->>'workspaceId'
    AND o.payload->'actor'->>'teamId' = o.payload->>'teamId'
    AND o.payload->'actor'->>'channelId' = o.payload->>'channelId'
    AND o.payload->'actor'->'generation' = o.payload->'generation'
    AND jsonb_typeof(o.payload->'actor'->'slackUserId') = 'string'
    AND binding.b->>'teamId' = o.payload->>'teamId'
    AND binding.b->>'channelId' = o.payload->>'channelId'
    AND binding.b->'generation' = o.payload->'generation'
    AND coalesce(binding.b->'revision', '0'::jsonb) = o.payload->'actor'->'policyRevision'
    AND o.payload->>'mentionTs' ~ '^\d{9,12}\.\d{6}$'
    AND jsonb_typeof(o.payload->'question') = 'string'
    AND jsonb_typeof(o.payload->'text') = 'string'
    AND NOT EXISTS (SELECT 1 FROM slack_message m WHERE m.outbox_id = o.id)
),
ordered AS (
  SELECT sent.*,
    row_number() OVER (
      PARTITION BY conversation_id ORDER BY (p->>'mentionTs')::numeric DESC, outbox_id DESC
    ) AS back
  FROM sent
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
