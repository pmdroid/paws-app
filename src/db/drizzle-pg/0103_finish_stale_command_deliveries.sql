UPDATE job AS delivery
SET status = 'done', finished_at = (extract(epoch FROM statement_timestamp()) * 1000)::bigint
FROM work_item AS item
WHERE delivery.status = 'pending'
  AND delivery.queue LIKE 'core.command.deliver:%'
  AND delivery.payload->'command'->>'itemId' = item.id
  AND item.state IN ('cancelled', 'completed', 'merged');
