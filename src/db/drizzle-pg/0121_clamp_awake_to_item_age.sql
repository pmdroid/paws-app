WITH item_age AS (
  SELECT id, greatest(0, floor(extract(epoch FROM current_timestamp) * 1000)::bigint - created_at) AS age_ms
  FROM work_item
)
UPDATE work_item AS item
SET implement_ms = least(item.implement_ms, item_age.age_ms),
    fix_ms = least(item.fix_ms, item_age.age_ms),
    closeout_ms = least(item.closeout_ms, item_age.age_ms),
    last_mono_ms = NULL,
    last_mono_instance = NULL,
    last_wall_ms = NULL
FROM item_age
WHERE item.id = item_age.id
  AND greatest(item.implement_ms, item.fix_ms, item.closeout_ms) > item_age.age_ms;
