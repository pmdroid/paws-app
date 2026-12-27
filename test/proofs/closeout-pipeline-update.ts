import { createFakeGitReader } from "../../src/closeout-spec";
import { getRunProfileSteps, saveRunProfileSteps } from "../../src/db";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { stage } from "../stage-fixture";
import fixRound from "./closeout-fix-round";
import type { Proof } from "./harness";

const yaml = "version: 1\npipeline:\n  - use: verify-widgets\n";
const calls: string[] = [];

function release(version: string) {
  const plugin = stage([], async () => {
    calls.push(version);
    return version === "1"
      ? { kind: "blocked", reason: "Shelf service unavailable" }
      : { kind: "pass", evidence: [] };
  });
  const definition = { ...plugin.definition, implementationVersion: version };
  return [{ plugin: { ...plugin, definition } }];
}

const proof: Proof = {
  covers: ["src/loop/pipeline.ts", "src/loop/orchestrator.ts"],
  summary:
    "A check plugin is updated while its work waits. The old attempt stops, and a retry starts a new one that uses the new version.",
  config: "[experimental]\nplugin_system = true\n",
  files: { ".agents/paws.yaml": yaml },
  readRepositoryConfig: (path) =>
    readMirrorRepositoryConfig(path, createFakeGitReader({ ".agents/paws.yaml": yaml })),
  policy: `specVersion: "0.1"
items:
  - id: always
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
`,
  agent: fixRound.agent,
  verifyStages: release("1"),
  async run(proofRun) {
    calls.length = 0;
    const reaches = (...states: string[]) =>
      proofRun.waitFor(`the work is ${states.join(" or ")}`, async () =>
        states.includes((await proofRun.itemState()) ?? ""),
      );
    await proofRun.delegate();
    await reaches("awaiting_input");
    const early = (await proofRun.itemRunId())!;
    // Why: A run saved before its repository was known has neither the settings nor the checks.
    await proofRun.store.transaction(function* (q) {
      const {
        repositoryConfig: _,
        pipeline: __,
        ...saved
      } = (yield* getRunProfileSteps(q, early)) as Record<string, unknown>;
      yield* saveRunProfileSteps(q, early, saved, Date.now());
    });
    await proofRun.answerInLinear("Retry Closeout");
    await reaches("failed", "merged");
    await proofRun.flushLinear();
    proofRun.expect(
      "An attempt without its list of checks stops and says what to do",
      (await proofRun.itemState()) === "failed" &&
        JSON.stringify(proofRun.linear.progress).includes(
          "This attempt started before Paws read the checks",
        ),
      proofRun.linear.progress,
    );
    await proofRun.answerInLinear("Please try again");
    await reaches("awaiting_input");
    const first = await proofRun.itemRunId();
    proofRun.expect("The next attempt has the check", first !== early, { early, first });
    proof.verifyStages = release("2");
    await proofRun.restart();
    await proofRun.answerInLinear("Retry Closeout");
    await reaches("failed", "merged");
    await proofRun.flushLinear();
    proofRun.expect(
      "The old attempt stops and says what to do",
      (await proofRun.itemState()) === "failed" &&
        JSON.stringify(proofRun.linear.progress).includes(
          "The verify-widgets plugin changed during this attempt. Retry to start a new attempt.",
        ),
      proofRun.linear.progress,
    );
    await proofRun.answerInLinear("Please try again");
    await reaches("merged");
    const second = await proofRun.itemRunId();
    proofRun.expect("The retry starts a new attempt", !!second && second !== first, {
      first,
      second,
    });
    proofRun.expect(
      "Only the new version decides the merge",
      calls.at(-1) === "2" && calls.indexOf("2") === calls.lastIndexOf("1") + 1,
      calls,
    );
  },
};
export default proof;
