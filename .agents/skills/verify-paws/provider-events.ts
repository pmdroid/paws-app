import assert from "node:assert/strict";
import { DEFAULT_ISSUE_VM } from "../../../src/issue-vm/resources";
import { issueVmUnit } from "../../../src/runner-daemon";

export function providerFailure(events: string, boot: string) {
  const failed = events.match(/PAWS failed-(setup|disk|host|nested-kvm)(?:-[0-9]+)?\b/);
  if (failed) return failed[0];
  if (boot.includes("reason=pool_full")) return "Not enough free space for the issue VM's disk";
  if (boot.includes("reconcileIssueVms.start")) return "Provider refused to start an issue VM";
  if (boot.includes("reconcileIssueVms.remove")) return "Disk listing or cleanup failed";
  return null;
}

export function providerCycles(events: string, id: string) {
  const unit = issueVmUnit(id, 1, DEFAULT_ISSUE_VM);
  const observed = [];
  for (const [, step, name] of events.matchAll(/^PAWS (started|stopped) (\S+)\s*$/gm)) {
    assert.equal(name, unit);
    observed.push(step);
  }
  assert.deepEqual(observed, ["started", "stopped", "started", "stopped"]);
  return { unit, observed };
}
