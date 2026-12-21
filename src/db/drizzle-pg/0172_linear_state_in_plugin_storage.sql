-- Copy what Paws stores about a Linear connection into the storage the Linear source plugin owns:
-- an install for the workspace, its cursors, request budget, settings, id mappings and linked
-- people. Nothing is moved out of the Linear tables, and nothing reads the copy yet: the built-in
-- Linear code keeps running on its own tables until the switch, which runs the copy again first.
-- Run again, the copy never moves a cursor or budget window back, keeps mappings and links the
-- plugin already made, and leaves alone an install that is disconnected, connecting, or connected
-- to another Linear organization.
CREATE FUNCTION paws_ulid(p_ms bigint) RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  output text := '';
  remaining bigint := p_ms;
BEGIN
  FOR i IN 1..10 LOOP
    output := substr(alphabet, (remaining % 32)::int + 1, 1) || output;
    remaining := remaining / 32;
  END LOOP;
  FOR i IN 1..16 LOOP
    output := output || substr(alphabet, floor(random() * 32)::int + 1, 1);
  END LOOP;
  RETURN output;
END $$;
--> statement-breakpoint
CREATE FUNCTION copy_linear_state_to_plugin(p_workspace text, p_now bigint) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_org text;
  v_only boolean;
  v_install text;
  v_state text;
  v_account text;
  v_id text;
BEGIN
  SELECT linear_organization_id INTO v_org FROM workspace WHERE id = p_workspace;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  -- Rows that name no Linear organization belong to the workspace only when it is the only one.
  SELECT count(*) = 1 INTO v_only FROM workspace WHERE linear_organization_id IS NOT NULL;

  SELECT id, state, account_id INTO v_install, v_state, v_account
  FROM issue_source_install WHERE workspace_id = p_workspace AND source = 'linear' FOR UPDATE;
  IF v_install IS NULL THEN
    v_id := paws_ulid(p_now);
    INSERT INTO issue_source_install
      (id, workspace_id, source, instance, state, account_id, connected_at, created_at, updated_at)
    VALUES (
      v_id, p_workspace, 'linear',
      CASE WHEN EXISTS (SELECT 1 FROM issue_source_install WHERE instance = 'linear')
        THEN 'linear-' || lower(right(v_id, 8)) ELSE 'linear' END,
      'connected', v_org, p_now, p_now, p_now)
    ON CONFLICT DO NOTHING;
    SELECT id, state, account_id INTO v_install, v_state, v_account
    FROM issue_source_install WHERE workspace_id = p_workspace AND source = 'linear' FOR UPDATE;
  END IF;
  IF v_install IS NULL OR v_state <> 'connected' OR v_account IS DISTINCT FROM v_org THEN
    RETURN NULL;
  END IF;

  -- Cursors, stored the way the plugin's cursor() reads them: a boxed decimal string.
  INSERT INTO issue_source_state (install_id, area, key, value, updated_at)
  SELECT v_install, 'cursor', c.key, jsonb_build_object('v', c.ms::text), p_now
  FROM (
    SELECT CASE s.name
        WHEN 'linear:webhook' THEN 'webhook'
        WHEN 'linear:webhook-session' THEN 'webhook-session'
        WHEN 'linear:webhook-missed' THEN 'webhook-missed'
        WHEN 'linear' THEN 'catch-up'
        WHEN 'linear.poll.due' THEN 'poll-due'
      END AS key, s.cursor_ms AS ms
    FROM sync_cursor s
    WHERE s.name IN ('linear:webhook', 'linear:webhook-session', 'linear:webhook-missed', 'linear',
      'linear.poll.due')
    UNION ALL
    SELECT s.name, s.cursor_ms
    FROM sync_cursor s
    WHERE s.name LIKE 'delegated:%'
      AND (v_only OR EXISTS (
        SELECT 1 FROM linear_session l
        WHERE l.organization_id = v_org AND l.issue_id = split_part(s.name, ':', 2)))
  ) c
  ON CONFLICT (install_id, area, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    WHERE coalesce(issue_source_state.value->>'v', '') !~ '^-?[0-9]{1,18}$'
      OR (issue_source_state.value->>'v')::bigint < (EXCLUDED.value->>'v')::bigint;

  -- The request budget: the newest window, plus its hold and learned limit as a value.
  INSERT INTO issue_source_budget (install_id, name, window_start, spent)
  SELECT v_install, 'requests', b.window_start, LEAST(GREATEST(b.spent, 0), 2147483647)::int
  FROM linear_request_budget b ORDER BY b.window_start DESC, b.spent DESC LIMIT 1
  ON CONFLICT (install_id, name) DO UPDATE
    SET window_start = EXCLUDED.window_start, spent = EXCLUDED.spent
    WHERE issue_source_budget.window_start < EXCLUDED.window_start
      OR (issue_source_budget.window_start = EXCLUDED.window_start
        AND issue_source_budget.spent < EXCLUDED.spent);

  -- Settings, per-member choices and each item's delegation, as boxed values. The copy of a setting follows the setting.
  INSERT INTO issue_source_state (install_id, area, key, value, updated_at)
  SELECT v_install, 'value', v.key, jsonb_build_object('v', v.value), p_now
  FROM (
    SELECT 'requests-hold' AS key,
      jsonb_build_object('holdUntil', b.hold_until, 'limit', b.request_limit) AS value
    FROM (SELECT hold_until, request_limit FROM linear_request_budget
      ORDER BY window_start DESC, spent DESC LIMIT 1) b
    UNION ALL
    SELECT CASE s.key WHEN 'linear.session_done' THEN 'session-done' ELSE 'outbox-not-before' END,
      to_jsonb(s.value)
    FROM setting s WHERE s.key IN ('linear.session_done', 'linear_outbox_not_before')
    UNION ALL
    SELECT 'session-detail:' || m.user_id, to_jsonb(m.linear_session_detail)
    FROM workspace_member m
    WHERE m.workspace_id = p_workspace AND m.linear_session_detail IS NOT NULL
    UNION ALL
    SELECT 'delegation:' || d.item_id || ':' || d.issue_id, to_jsonb(d) - 'item_id' - 'issue_id'
    FROM linear_task_delegation d
    WHERE v_only OR EXISTS (
      SELECT 1 FROM linear_session l WHERE l.organization_id = v_org AND l.issue_id = d.issue_id)
  ) v
  ON CONFLICT (install_id, area, key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;

  -- Id mappings: agent sessions (whose id is the Paws session id), comments already taken in,
  -- and the keys of webhook deliveries already received, so a redelivery after the switch is
  -- recognised. A mapping the plugin already holds wins.
  INSERT INTO issue_source_id (install_id, kind, external_id, local_id, created_at)
  SELECT v_install, 'session', l.session_id, l.session_id, l.created_at
  FROM linear_session l
  WHERE l.organization_id = v_org OR (l.organization_id IS NULL AND v_only)
  ON CONFLICT (install_id, kind, external_id) DO NOTHING;

  INSERT INTO issue_source_id (install_id, kind, external_id, local_id, created_at)
  SELECT v_install, 'comment', c.comment_id, c.issue_id, p_now
  FROM linear_comment c
  WHERE c.organization_id = v_org OR (c.organization_id IS NULL AND v_only)
  ON CONFLICT (install_id, kind, external_id) DO NOTHING;

  INSERT INTO issue_source_id (install_id, kind, external_id, local_id, created_at)
  SELECT v_install, 'inbox-key', e.dedupe_key, coalesce(e.session_id, e.dedupe_key), e.received_at
  FROM inbox_event e
  LEFT JOIN linear_session l ON l.session_id = e.session_id
  WHERE (l.organization_id = v_org OR (l.organization_id IS NULL AND v_only))
  ON CONFLICT (install_id, kind, external_id) DO NOTHING;

  -- Members' Linear accounts become linked identities of the install.
  INSERT INTO linked_identity (install_id, external_id, workspace_id, user_id, linked_by, linked_at)
  SELECT v_install, u.linear_user_id, m.workspace_id, m.user_id, 'plugin', p_now
  FROM workspace_member m JOIN workspace_user u ON u.id = m.user_id
  WHERE m.workspace_id = p_workspace AND u.linear_user_id IS NOT NULL
  ON CONFLICT (install_id, external_id) DO NOTHING;

  RETURN v_install;
END $$;
--> statement-breakpoint
SELECT copy_linear_state_to_plugin(id, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
FROM workspace ORDER BY created_at, id;
