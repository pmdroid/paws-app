-- The recovery job became the publish job. Jobs that wait or ran keep holding their run under the new name.
UPDATE "job" SET "queue" = 'publish_bundle', "job_key" = 'publish_bundle' || substr("job_key", length('recover_publication') + 1) WHERE "queue" = 'recover_publication' AND "job_key" LIKE 'recover_publication:%';
