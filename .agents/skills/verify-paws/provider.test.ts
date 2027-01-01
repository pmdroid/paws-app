import { expect, test } from "bun:test";
import { providerCycles, providerFailure } from "./provider-events";

const id = "01MAWQNS3B5YGB1GSFQ2J28D3S";
const unit = "paws-issue-vm@" + id + "-1-4-8.service";
const cycle = ["started", "stopped"].map((step) => "PAWS " + step + " " + unit + "\r\n").join("");

test("the issue VM starts and stops twice on the original unit", () => {
  const events = "PAWS disk\nPAWS enrolled\n" + cycle + cycle;
  expect(providerCycles(events, id).unit).toBe(unit);
  expect(() => providerCycles(cycle, id)).toThrow();
  expect(() => providerCycles(events.replace("stopped", "missing"), id)).toThrow();
  expect(() => providerCycles(events.replace("-1-4-8", "-2-4-8"), id)).toThrow();
  expect(() => providerCycles(events.replace("-1-4-8", "-1-2-4"), id)).toThrow();
  expect(() => providerCycles(events + cycle, id)).toThrow();
});

test("report only recognized failures from the private console", () => {
  expect(providerFailure("PAWS enrolled", "")).toBeNull();
  expect(providerFailure("PAWS failed-disk-24 private", "")).toBe("PAWS failed-disk-24");
  expect(providerFailure("PAWS failed-nested-kvm", "")).toBe("PAWS failed-nested-kvm");
  expect(providerFailure("", "issue_vm_waiting reason=pool_full private")).toBe(
    "Not enough free space for the issue VM's disk",
  );
  expect(providerFailure("", "runner-daemon.reconcileIssueVms.start private")).toBe(
    "Provider refused to start an issue VM",
  );
});
