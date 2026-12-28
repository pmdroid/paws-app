import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MINIMUM_RUNNER_VERSION, RunnerEventSchema } from "../src/runner-protocol";
import {
  checkRunnerCompatibility,
  compatibilityFailures,
  compatibilityPairs,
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
  const sent = samples.map((sample) => JSON.stringify(sample));
  expect(sent).toContainEqual(expect.stringMatching(/"head":"a{40}","selectedBy":"direct"/));
  expect(sent).toContainEqual(expect.stringMatching(/^\{"type":"recall","query"/));
  expect(sent).toContainEqual(expect.stringMatching(/^\{"type":"recall","id"/));
  expect(sent).toContainEqual(expect.stringMatching(/"options":\["a+",\{"label":"a+","value"/));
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
      eventRefusals: [
        "rejected fields of the closeout event: event.progress.testSelection.head",
        "did not take the preview event: Error: Runner request failed with HTTP 403.",
      ],
      unsampledEvents: ["preview"],
    },
    { paws: "49123a944", runner: "v0.1.111" },
  );
  expect(failures).toEqual([
    "Paws 49123a944 rejected fields of the closeout event: event.progress.testSelection.head, runner v0.1.111",
    "Paws 49123a944 did not take the preview event: Error: Runner request failed with HTTP 403., runner v0.1.111",
    "The check could not build a preview event.",
  ]);
});

test("a runner can send a heartbeat field Paws does not know", async () => {
  const report = await checkRunnerCompatibility({
    pawsTree: tree,
    runnerTree: tree,
    root: temporaryRoot(),
    unknownHostField: "newerHostField",
  });
  expect(compatibilityFailures(report)).toEqual([]);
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

test("a release from before runner tokens is left out, and a deployed Paws without them stops the check", async () => {
  const minimum = `v${MINIMUM_RUNNER_VERSION.join(".")}`;
  const tokens = (...refs: string[]) => {
    return async (ref: string) => refs.includes(ref);
  };
  const deployed = { pawsRef: "deployed", runnerRef: "." };
  expect(await compatibilityPairs(deployed, tokens("deployed"))).toEqual({
    pairs: [{ paws: "deployed", runner: ".", preDeploy: false }],
    skipped: [`runner ${minimum} against this Paws: this runner has no token yet`],
  });
  expect(await compatibilityPairs(deployed, tokens("deployed", minimum))).toEqual({
    pairs: [
      { paws: "deployed", runner: ".", preDeploy: false },
      { paws: ".", runner: minimum },
    ],
    skipped: [],
  });
  await expect(compatibilityPairs(deployed, tokens())).rejects.toThrow(
    "Deploy a Paws with runner tokens first, or name the commit that is about to be deployed.",
  );
  expect(await compatibilityPairs({ ...deployed, pawsFirst: true }, tokens())).toEqual({
    pairs: [{ paws: ".", runner: "." }],
    skipped: [
      "runner . against Paws deployed: this Paws has no runner tokens yet",
      `runner ${minimum} against this Paws: this runner has no token yet`,
    ],
  });
});
