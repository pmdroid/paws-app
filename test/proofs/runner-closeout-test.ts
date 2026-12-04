import candidateCi, { checks } from "./candidate-ci-shards";
import type { Proof } from "./harness";

export default {
  covers: candidateCi.covers,
  summary: "Closeout runs test without candidate CI and waits for pull request CI before merging.",
  policy: candidateCi.policy,
  agent: candidateCi.agent,
  remoteExecution: candidateCi.remoteExecution,
  ciPending: true,
  files: {
    "widgets.test.ts":
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("widget count", () => expect(readFileSync("widgets.txt", "utf8")).toBe("12\\n"));\n',
  },
  async run(proof) {
    await proof.delegate();
    const opened = await proof.waitFor(
      "Closeout accepts the candidate and opens the pull request while CI is pending",
      () => proof.github.opened.length === 1,
    );
    const candidatePushes = proof.github.git.calls.filter((args) =>
      args.some((arg) => arg.includes("refs/heads/paws-ci/")),
    );
    const candidateRequests = proof.github.calls.filter(({ path }) =>
      /paws-ci|actions\/workflows\/ci\.yml\/runs/.test(path),
    );
    const state = await proof.itemState();
    const body = proof.github.opened[0]?.body ?? "";
    const runnerChecks = checks.map(({ fromCi }) => fromCi ?? []);
    proof.expect(
      "Closeout passes test with no candidate CI while pull request CI is pending",
      opened &&
        state === "merge_queue" &&
        body.includes("- test (command): passed attempt") &&
        !body.includes("from CI run") &&
        runnerChecks.length > 0 &&
        runnerChecks.every((fromCi) => !fromCi.includes("test")) &&
        candidatePushes.length === 0 &&
        candidateRequests.length === 0 &&
        proof.github.merged.size === 0,
      { state, candidatePushes, candidateRequests, runnerChecks, body },
    );
    proof.github.ci.pending = false;
    proof.expect(
      "the pull request merges when its CI passes",
      await proof.waitFor(
        "pull request CI passes and the item merges",
        async () => (await proof.itemState()) === "merged",
      ),
      { state: await proof.itemState() },
    );
  },
} satisfies Proof;
