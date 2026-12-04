UPDATE work_item AS item
SET turn_count = turns.total
FROM (
  SELECT item_id, count(*) AS total
  FROM work_item_event
  WHERE event = 'turn_ended'
  GROUP BY item_id
) AS turns
WHERE item.id = turns.item_id;
