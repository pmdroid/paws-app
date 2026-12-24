UPDATE issue_vm_spend SET snapshots = jsonb_build_object('boat', boat_snapshot) WHERE boat_snapshot IS NOT NULL;
