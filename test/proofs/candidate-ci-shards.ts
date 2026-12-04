import { join } from "node:path";
import { CI_TEST_SHARDS, createFakeCiRuns, type FakeCiRun } from "../../src/github";
import type { Proof } from "./harness";

export default {
  covers: ["src/github/ci-result.ts"],
  summary:
    "Closeout takes the nine successful candidate test shards while packaging is still running.",
  policy: `specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 10
    ci: "test (*)"
    select:
      runner: bun
      full_on: ["widgets.txt"]
`,
  agent: ({ purpose, worktree }) =>
    purpose === "implement"
      ? [
          { type: "fs_write", path: join(worktree, "widgets.txt"), content: "12\n" },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-qm", "Count widgets per shelf"],
            cwd: worktree,
          },
        ]
      : [],
  async run(proof) {
    const runs: FakeCiRun[] = [];
    const ci = createFakeCiRuns(runs);
    const request = proof.github.client.request.bind(proof.github.client);
    let jobReads = 0;
    let artifactReads = 0;
    proof.github.client.request = async (input) => {
      const sha = /head_sha=(\w+)/.exec(input.path)?.[1];
      if (sha && input.path.includes("/actions/workflows/ci.yml/runs") && runs.length === 0) {
        runs.push({
          id: 41,
          head_sha: sha,
          head_branch: "paws-ci/PAS-1",
          status: "in_progress",
          jobs: [
            ...CI_TEST_SHARDS.map((name) => ({ name, status: "completed", conclusion: "success" })),
            { name: "rpm", status: "in_progress", conclusion: null },
          ],
        });
      }
      if (input.path.includes("/actions/runs/41/jobs?")) jobReads++;
      if (input.path.includes("/actions/runs/41/artifacts")) artifactReads++;
      return ci.respond(input) ?? request(input);
    };
    await proof.delegate();
    const settled = await proof.waitFor(
      "the item merges with candidate packaging still running",
      async () => ["merged", "failed", "awaiting_input"].includes((await proof.itemState()) ?? ""),
    );
    const transitions = await proof.transitions();
    const files = await proof.originMainFiles();
    proof.expect(
      "Closeout takes the candidate CI result and publishes the change without the artifact",
      settled &&
        (await proof.itemState()) === "merged" &&
        proof.github.opened.length === 1 &&
        runs[0]?.status === "in_progress" &&
        jobReads > 0 &&
        artifactReads === 0 &&
        transitions.some((row) => row.event === "closeout_accepted") &&
        files.includes("widgets.txt"),
      { state: await proof.itemState(), runs, jobReads, artifactReads, transitions, files },
    );
  },
} satisfies Proof;
