import { join } from "node:path";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { getCloseoutProgress, listWorkItems } from "../../src/db";
import { fakeMergeReadiness } from "../../packages/plugin-github/src/github";
import { CI_TEST_SHARDS } from "../ci-shards";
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
    "test/ci-shards.ts",
    "src/loop/orchestrator.ts",
    "src/repository-config/**",
    "src/runner-backend/index.ts",
  ],
  files: { ".agents/paws.yaml": "version: 1\n" },
  summary: "Closeout uses the test shards from the pull request.",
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
    run_in: ci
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
    const request = proof.github.client.request.bind(proof.github.client);
    let jobReads = 0;
    proof.github.client.request = async (input) => {
      const response = await request(input);
      if (input.path === "/graphql") {
        const body = response.body as ReturnType<typeof fakeMergeReadiness>;
        const rollup = body?.data?.repository?.object?.statusCheckRollup;
        if (rollup) {
          jobReads++;
          rollup.contexts.nodes = CI_TEST_SHARDS.map((name) => ({
            name,
            conclusion: "SUCCESS",
            detailsUrl: "https://github.com/acme/widgets/actions/runs/41/job/99",
          }));
        }
      }
      return response;
    };
    await proof.start();
    const settled = await proof.waitFor(
      "the item merges after its pull request checks pass",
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
      "The runner skips test and Closeout records the pull request CI result",
      checks.length === 1 &&
        JSON.stringify(checks[0]?.fromCi) === '["test"]' &&
        test?.status === "from_ci" &&
        test.result === undefined &&
        testProgress?.state === "passed" &&
        (testProgress.detail ?? "").includes("/actions/runs/41"),
      { checks, testProgress },
    );
    proof.expect(
      "Closeout takes the pull request CI result and publishes the change without the artifact",
      settled &&
        (await proof.itemState()) === "merged" &&
        proof.github.opened.length === 1 &&
        jobReads > 0 &&
        transitions.some((row) => row.event === "closeout_accepted") &&
        files.includes("widgets.txt"),
      { state: await proof.itemState(), jobReads, transitions, files },
    );
  },
} satisfies Proof;
