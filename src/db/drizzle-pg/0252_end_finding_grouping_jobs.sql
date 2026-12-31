-- The daily grouping of findings is gone and its jobs have no handler any more; left in place they would count as due work forever.
DELETE FROM "job" WHERE "queue" IN ('findings.group', 'findings.group.tick', 'review-findings.backfill');
