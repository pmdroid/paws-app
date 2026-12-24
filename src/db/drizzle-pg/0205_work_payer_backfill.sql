-- Work that already has a VM or ran a turn did so on its member's accounts.
UPDATE "work_item" SET "paid_by" = 'member' WHERE EXISTS (SELECT 1 FROM "issue_vm" WHERE "issue_vm"."item_id" = "work_item"."id") OR EXISTS (SELECT 1 FROM "run" WHERE "run"."item_id" = "work_item"."id");
