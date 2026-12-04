UPDATE closeout_progress AS progress
SET decision = 'superseded', finished_at = (extract(epoch FROM statement_timestamp()) * 1000)::bigint
WHERE progress.finished_at IS NULL
  AND progress.decision IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM work_item AS item
    WHERE item.id = progress.item_id
      AND item.state IN ('running', 'verifying', 'recovering', 'paused', 'awaiting_input')
  );
