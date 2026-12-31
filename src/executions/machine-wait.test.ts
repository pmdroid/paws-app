import { expect, test } from "bun:test";
import { machineWaitLine, RUNNER_OFFLINE_MS, type WorkMachine } from "./machine-wait";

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
