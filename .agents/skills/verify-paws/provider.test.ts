import { expect, test } from "bun:test";
import { providerCycles, providerFailure } from "./provider-events";

const id = "01MAWQNS3B5YGB1GSFQ2J28D3S";
const unit = "paws-issue-vm@" + id + "-1-2-4.service";
const cycle = ["started", "checked", "stopped"]
  .map((step) => "PAWS " + step + " " + unit + "\r\n")
  .join("");

test("each boot must pass its own sleep check on the original unit", () => {
  const events = "PAWS pool\nPAWS enrolled\n" + cycle + cycle;
  expect(providerCycles(events, id, 4).unit).toBe(unit);
  expect(() => providerCycles(events, id, 8)).toThrow();
  expect(() => providerCycles(cycle, id, 4)).toThrow();
  expect(() => providerCycles(events.replace("checked", "missing"), id, 4)).toThrow();
  expect(() => providerCycles(events.replace("-1-2-4", "-2-2-4"), id, 4)).toThrow();
  expect(() => providerCycles(events + cycle, id, 4)).toThrow();
});

test("report only recognized failures from the private console", () => {
  expect(providerFailure("PAWS refused account homes are not on a tmpfs private", "")).toBe(
    "account homes are not on a tmpfs",
  );
  expect(providerFailure("PAWS enrolled", "")).toBeNull();
  expect(providerFailure("PAWS failed-pool-24 private", "")).toBe("PAWS failed-pool-24");
  expect(providerFailure("PAWS failed-nested-kvm", "")).toBe("PAWS failed-nested-kvm");
  expect(providerFailure("PAWS refused private", "")).toBe("The guest refused the sleep check");
  expect(providerFailure("", "issue_vm_waiting reason=pool_full private")).toBe(
    "Insufficient space in the provider thin pool",
  );
  expect(providerFailure("", "runner-daemon.reconcileIssueVms.start private")).toBe(
    "Provider refused to start an issue VM",
  );
});
