UPDATE agent_usage AS usage
SET billing = CASE
  WHEN usage.billing IS NULL AND account.auth = 'api_key' THEN 'pay_per_use'
  ELSE 'included'
END
FROM agent_account AS account
WHERE usage.account_id = account.id
  AND usage.workspace_id = account.workspace_id
  AND (
    (usage.billing IS NULL AND account.auth IN ('subscription', 'api_key'))
    OR (usage.billing = 'extra_usage' AND account.extra_usage = 0)
  );
