INSERT INTO "runner_agent_policy" ("runner_id", "agent")
SELECT DISTINCT b."runner_id", b."agent"
FROM "agent_account_binding" b
JOIN "runner" r ON r."id" = b."runner_id"
WHERE b."removed_at" IS NULL
  AND r."revoked_at" IS NULL
  AND r."status" <> 'revoked'
ON CONFLICT DO NOTHING;
