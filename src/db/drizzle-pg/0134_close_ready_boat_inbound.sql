INSERT INTO job (queue, job_key, payload, run_at, created_at)
SELECT 'member_vm.close_inbound', 'member_vm.close_inbound', '{}'::jsonb, t.now, t.now
FROM (SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now) t
WHERE EXISTS (
  SELECT 1 FROM member_vm
  WHERE provider = 'boat' AND step = 'ready' AND failure IS NULL AND delete_step IS NULL
)
ON CONFLICT (job_key) DO NOTHING;
