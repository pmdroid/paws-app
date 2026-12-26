import { join } from "node:path";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { getCloseoutProgress, listWorkItems } from "../../src/db";
import { createFakeCiRuns, type FakeCiRun } from "../../packages/plugin-github/src/github";
import { CI_TEST_SHARDS } from "../../src/loop/candidate-ci";
import { cloneRunnerPg } from "../e2e-harness";
import { runnerCheckout } from "../helpers";
import type { Proof } from "./harness";

export const checks: { fromCi?: readonly string[]; report: string }[] = [];

export async function runner(options: RunAgentOptions): Promise<RunAgentResult> {
  if (options.checkpoint !== false) return runAgent(options);
  const session = createCloseoutSession(options.worktreePath, {
    policy: async () => workspacePolicyFiles(options.worktreePath),
    fromCi: options.fromCi,
    carried: options.carried,
  });
  await session.runRemaining();
  const report = await session.report();
  checks.push({ fromCi: options.fromCi, report });
  return {
    role: options.role,
    stopReason: "end_turn",
    authRequired: false,
    agentExited: true,
    cancelled: false,
    timedOut: false,
    closeoutReport: report,
  };
}

export default {
  covers: [
    "packages/plugin-github/src/host/github-runs.ts",
    "src/loop/candidate-ci.ts",
    "src/loop/orchestrator.ts",
    "src/repository-config/**",
    "src/runner-backend/index.ts",
  ],
  files: { ".agents/paws.yaml": "version: 1\ncloseout: { test: ci }\n" },
  summary: "Closeout takes the successful candidate test shards while packaging is still running.",
  policy: `specVersion: "0.1"
items:
  - id: lint
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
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
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () => cloneRunnerPg({ owner: "acme", repo: "widgets" }, runner, db),
  }),
  agent: ({ purpose, itemId }) => {
    if (purpose !== "implement") return [];
    const worktree = runnerCheckout(process.env.PAWS_HOME!, itemId);
    return [
      { type: "fs_write", path: join(worktree, "widgets.txt"), content: "12\n" },
      { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
      {
        type: "terminal",
        command: "git",
        args: ["commit", "-qm", "Count widgets per shelf"],
        cwd: worktree,
      },
    ];
  },
  async run(proof) {
    const runs: FakeCiRun[] = [];
    const ci = createFakeCiRuns(runs);
    const request = proof.github.client.request.bind(proof.github.client);
    let jobReads = 0;
    let artifactReads = 0;
    proof.github.client.request = async (input) => {
      const sha = /head_sha=(\w+)/.exec(input.path)?.[1];
      if (sha && runs.length === 0) {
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
      if (input.path.includes("/actions/runs/41/attempts/1/jobs?")) jobReads++;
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
    const [item] = await listWorkItems(proof.store);
    const progress = item?.acceptedHead
      ? await getCloseoutProgress(proof.store, item.id, item.acceptedHead)
      : null;
    const runnerReport = JSON.parse(checks[0]?.report ?? "{}");
    const test = runnerReport.required?.find((entry: { id: string }) => entry.id === "test");
    const testProgress = progress?.steps.find((step) => step.id === "test");
    proof.expect(
      "The runner skips test and Closeout records the candidate CI result",
      checks.length === 1 &&
        JSON.stringify(checks[0]?.fromCi) === '["test"]' &&
        test?.status === "from_ci" &&
        test.result === undefined &&
        testProgress?.state === "passed" &&
        (testProgress.detail ?? "").includes("/actions/runs/41"),
      { checks, testProgress },
    );
    proof.expect(
      "Closeout takes the candidate CI result and publishes the change without the artifact",
      settled &&
        (await proof.itemState()) === "merged" &&
        proof.github.opened.length === 1 &&
        proof.github.git.calls.some((args) =>
          args.some((arg) => arg.includes("refs/heads/paws-ci/")),
        ) &&
        runs[0]?.status === "in_progress" &&
        jobReads > 0 &&
        artifactReads === 0 &&
        transitions.some((row) => row.event === "closeout_accepted") &&
        files.includes("widgets.txt"),
      { state: await proof.itemState(), runs, jobReads, artifactReads, transitions, files },
    );
  },
} satisfies Proof;
