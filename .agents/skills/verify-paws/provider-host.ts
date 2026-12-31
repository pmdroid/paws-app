import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { issueVmReconciler } from "../../../src/runner-cli/daemon";
import {
  createRunnerHostSampler,
  fileIssueVmDiskHelper,
  issueVmDisks,
  openRunnerDaemon,
  systemdIssueVmUnits,
} from "../../../src/runner-daemon";

assert.equal(readFileSync("/sys/class/dmi/id/product_name", "utf8").trim(), "paws-provider-proof");
const root = "/var/lib/paws-runner";
const daemon = openRunnerDaemon({
  root,
  ...JSON.parse(readFileSync("/etc/paws-runner/config.json", "utf8")),
  sampleHost: createRunnerHostSampler({ workRoot: root }),
});
const token = readFileSync("/var/lib/paws-runner/enrollment", "utf8");
unlinkSync("/var/lib/paws-runner/enrollment");
assert.equal((await daemon.enroll("Disposable VM host", token)).phase, "paired");
console.log("PAWS enrolled");
const disks = issueVmDisks(fileIssueVmDiskHelper());
const units = systemdIssueVmUnits();
assert.deepEqual(await units.active(), []);
assert.deepEqual(await disks.list(), []);
let clock = 0;
const reconcile = issueVmReconciler(
  daemon,
  {
    ...units,
    async start(unit) {
      await units.start(unit);
      assert((await units.active()).includes(unit));
      console.log("PAWS started", unit);
    },
    async stop(unit) {
      await units.stop(unit);
      assert.deepEqual(await units.active(), []);
      console.log("PAWS stopped", unit);
    },
  },
  () => (clock += 60000),
  undefined,
  disks,
);
for (;;) {
  await daemon.heartbeat();
  await reconcile();
  await wait(1500);
}
