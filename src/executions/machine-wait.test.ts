import { expect, test } from "bun:test";
import type { IssueVm } from "../db";
import {
  issueVmWaitLine,
  machineWaitLine,
  RUNNER_OFFLINE_MS,
  type WorkMachine,
} from "./machine-wait";

const goldbox: WorkMachine = {
  id: "runner-1",
  name: "goldbox",
  status: "active",
  revoked: false,
  lastSeenAt: 1_000,
};

test("a paused, revoked or offline runner has a waiting reason", () => {
  expect(machineWaitLine(goldbox, 1_000)).toBeNull();
  expect(machineWaitLine({ ...goldbox, status: "draining" }, 1_000)).toBeNull();
  expect(machineWaitLine(null, 1_000)).toBeNull();
  expect(machineWaitLine({ ...goldbox, status: "paused" }, 1_000)).toBe(
    "Waiting: runner goldbox is paused. Resume it on the Runners page.",
  );
  expect(machineWaitLine({ ...goldbox, revoked: true }, 1_000)).toBe(
    "Waiting for a runner. The previous runner was removed.",
  );
  expect(machineWaitLine(goldbox, 1_000 + RUNNER_OFFLINE_MS)).toBe(
    "Waiting: runner goldbox is offline. Start it again so it reconnects.",
  );
});

test("issue VM waits name the VM without directing the owner to manage its runner", () => {
  const runner = { ...goldbox, issueVm: true, lastSeenAt: null };
  expect(machineWaitLine(runner, 1_000)).toBe("Waiting: the issue VM's runner is offline.");
  expect(machineWaitLine({ ...runner, status: "paused" }, 1_000)).toBe(
    "Waiting: the issue VM's runner is paused.",
  );
  expect(machineWaitLine({ ...runner, revoked: true }, 1_000)).toBe(
    "Waiting: the issue VM's runner was removed.",
  );
});

test("a VM that can't take a command yet says what the work waits for", () => {
  const line = (vm: Partial<IssueVm>) =>
    issueVmWaitLine({ operation: null, deletedAt: null, ...vm } as IssueVm);
  expect(issueVmWaitLine(null)).toBeNull();
  expect(line({ state: "deleted" })).toBeNull();
  expect(line({ state: "failed", deletedAt: 1 })).toBeNull();
  expect(line({ state: "awake" })).toBeNull();
  expect(line({ state: "awake", operation: "sleep" })).toBe("Waiting for its issue VM to wake");
  expect(line({ state: "asleep" })).toBe("Waiting for its issue VM to wake");
  expect(line({ state: "creating" })).toBe("Waiting for its issue VM to be created");
  expect(line({ state: "deleting" })).toBe("Waiting for its old issue VM to be deleted");
  expect(line({ state: "failed" })).toBe("Waiting for its issue VM to be replaced");
  expect(line({ state: "unknown" })).toBe("Waiting for its issue VM to answer");
});
