UPDATE "improvement"
SET "review_state" = 'rejected',
  "review_reason" = 'Daily findings are no longer filed from Improvements',
  "version" = "version" + 1
WHERE "review_state" <> 'rejected'
  AND "issue_id" IS NULL
  AND EXISTS (
    SELECT 1 FROM "improvement_source" s
    WHERE s."improvement_id" = "improvement"."id"
      AND s."source_kind" = 'daily_finding'
  );
