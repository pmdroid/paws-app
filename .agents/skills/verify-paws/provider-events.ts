import assert from "node:assert/strict";
import { issueVmUnit } from "../../../src/runner-daemon";

const sleepReasons = [
  "The VM did not answer the sign-in check",
  "The sign-in check in the VM did not finish",
  "runner credential store is not ready",
  "account homes are not on a tmpfs",
  "Agent sign-ins remain",
  "PAWS_APT_FAILURE",
];

export function sleepFailure(reason: string) {
  return (
    sleepReasons.find((message) => reason.includes(message)) ?? "The guest refused the sleep check"
  );
}

export function providerFailure(events: string, boot: string) {
  const failed = events.match(/PAWS failed-(setup|pool|host|nested-kvm)(?:-[0-9]+)?\b/);
  if (failed) return failed[0];
  if (boot.includes("reason=pool_full")) return "Insufficient space in the provider thin pool";
  if (boot.includes("reconcileIssueVms.start")) return "Provider refused to start an issue VM";
  if (boot.includes("reconcileIssueVms.remove")) return "Disk listing or cleanup failed";
  const refusal = events.match(/PAWS refused (.*)/);
  if (refusal) return sleepFailure(refusal[1]!);
  return null;
}

export function providerCycles(events: string, id: string, memoryGb: number) {
  const unit = issueVmUnit(id, 1, { vcpus: 2, memoryGb });
  const observed = [];
  for (const [, step, name] of events.matchAll(/^PAWS (started|checked|stopped) (\S+)\s*$/gm)) {
    assert.equal(name, unit);
    observed.push(step);
  }
  assert.deepEqual(observed, ["started", "checked", "stopped", "started", "checked", "stopped"]);
  return { unit, observed };
}
