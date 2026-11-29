import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RunnerEventSchema } from "../src/runner-protocol";
import {
  checkRunnerCompatibility,
  compatibilityFailures,
  eventSamples,
} from "../scripts/runner-compat";

const tree = resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot() {
  const dir = mkdtempSync(join(tmpdir(), "paws-runner-compat-"));
  roots.push(dir);
  return dir;
}

test("a compatible runner and Paws renew heartbeats and deliver a command with its sign-in", async () => {
  const report = await checkRunnerCompatibility({
    pawsTree: tree,
    runnerTree: tree,
    root: temporaryRoot(),
  });
  expect(compatibilityFailures(report)).toEqual([]);
}, 60_000);

test("every runner event type is sampled with every field its schema allows, and each sample is valid", () => {
  const samples = eventSamples(RunnerEventSchema as never) as { type: string }[];
  expect(new Set(samples.map((sample) => sample.type)).size).toBe(RunnerEventSchema.options.length);
  for (const sample of samples) expect(RunnerEventSchema.safeParse(sample).success).toBe(true);
  expect(samples).toContainEqual(
    expect.objectContaining({
      type: "closeout",
      progress: expect.objectContaining({
        type: "finished",
        testSelection: expect.objectContaining({ head: "a".repeat(40), selectedBy: "direct" }),
      }),
    }),
  );
});

test("a rejected event field fails naming the field and both revisions", () => {
  const failures = compatibilityFailures(
    {
      refusals: [],
      heartbeatError: null,
      delivered: true,
      rejected: [],
      credentialDelivered: true,
      issueVmError: null,
      issueVmBodies: [],
      eventRefusals: ["closeout event: event.progress.testSelection.head"],
      unsampledEvents: ["preview"],
    },
    { paws: "49123a944", runner: "v0.1.111" },
  );
  expect(failures).toEqual([
    "Paws 49123a944 rejected fields of runner v0.1.111's closeout event: event.progress.testSelection.head",
    "The check could not build a preview event.",
  ]);
});

test("a runner that sends a heartbeat field Paws does not know fails", async () => {
  const report = await checkRunnerCompatibility({
    pawsTree: tree,
    runnerTree: tree,
    root: temporaryRoot(),
    unknownHostField: "newerHostField",
  });
  const failures = compatibilityFailures(report);
  expect(failures.length).toBeGreaterThan(0);
  expect(failures[0]).toContain("rejected fields: newerHostField");
}, 60_000);

test("a runner reports its VM disks, and retries once without them when Paws refuses the field", async () => {
  const accepted = await checkRunnerCompatibility({
    pawsTree: tree,
    runnerTree: tree,
    root: temporaryRoot(),
  });
  expect(compatibilityFailures(accepted)).toEqual([]);
  expect(accepted.issueVmBodies).toEqual([["running", "sleepCheck", "disks"]]);
  const refused = await checkRunnerCompatibility({
    pawsTree: tree,
    runnerTree: tree,
    root: temporaryRoot(),
    refusedIssueVmField: "disks",
  });
  expect(compatibilityFailures(refused)).toEqual([]);
  expect(refused.issueVmBodies).toEqual([
    ["running", "sleepCheck", "disks"],
    ["running", "sleepCheck"],
  ]);
}, 120_000);
