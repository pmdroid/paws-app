import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { latestCandidateRisk, listWorkItemsByStates } from "../../src/db";
import { startInstalledPlugins } from "../../src/plugin-packages";
import { installPackagedPlugin } from "../packaged-plugin";
import { cloneRunnerPg } from "../e2e-harness";
import { runnerCheckout } from "../helpers";
import type { Proof } from "./harness";

let stages: Proof["verifyStages"];
let commands = 0;
const BASELINE = ".rulecheck/baseline.json";
const allowance = '{"rules":{"format":{"paths":{"widgets.txt":1}}}}';

async function runner(options: RunAgentOptions): Promise<RunAgentResult> {
  if (!options.checksCommand) return runAgent(options);
  commands++;
  const bin = join(options.pawsRoot, "proof-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "rulecheck"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "rulecheck 0.2.1"; exit 0; fi
if [ "$#" = 7 ] && [ "$(cat "$7")" = '${allowance}' ]; then
  echo '{"findings":[]}'
  exit 0
fi
echo '{"findings":[{"path":"widgets.txt","line":1,"column":1,"ruleId":"format","remediation":"Use one widget per line."}]}'
exit 1
`,
    { mode: 0o755 },
  );
  const session = createCloseoutSession(options.worktreePath, {
    policy: async () => workspacePolicyFiles(options.worktreePath),
    builtinRulecheck: true,
    basePath: [bin, dirname(Bun.which("git")!), "/bin"].join(":"),
  });
  return {
    role: options.role,
    stopReason: "end_turn",
    authRequired: false,
    agentExited: true,
    cancelled: false,
    timedOut: false,
    closeoutReport: await session.runRemaining(options.checksCommand.rulecheckMode),
  };
}

export default {
  covers: [
    "src/closeout-spec/run/rulecheck.ts",
    "src/closeout/run.ts",
    "src/loop/rulecheck-adapter.ts",
    "packages/plugin-rulecheck/src/*.ts",
  ],
  requireRulecheckAdapter: true,
  get verifyStages() {
    return stages;
  },
  summary: "An enforce-mode baseline allowance opens a high-risk PR that waits for approval.",
  publicUrl: "https://paws.example.test",
  files: {
    ".agents/paws.yaml": "version: 1\nrulecheck: { mode: enforce }\n",
    ".rulecheck/rules/format.rule.ts": "export {};\n",
  },
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () => cloneRunnerPg({ owner: "acme", repo: "widgets" }, runner, db),
  }),
  agent({ purpose, itemId }) {
    if (purpose !== "implement") return [];
    const cwd = runnerCheckout(process.env.PAWS_HOME!, itemId);
    return [
      { type: "fs_write", path: join(cwd, "widgets.txt"), content: "widget\n" },
      { type: "fs_write", path: join(cwd, BASELINE), content: allowance },
      { type: "terminal", command: "git", args: ["add", "widgets.txt", BASELINE], cwd },
    ];
  },
  async run(proof) {
    commands = 0;
    await installPackagedPlugin(proof.store, "rulecheck");
    const installed = await startInstalledPlugins({
      store: proof.store,
      folder: process.env.PAWS_HOME!,
      off: false,
    });
    stages = installed.stages;
    await proof.restart();
    await proof.start();
    const waiting = await proof.waitFor(
      "the published candidate waits for high-risk approval",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.github.opened.length === 1,
    );
    proof.expect(
      "The installed adapter uses exactly one checks command",
      commands === 1 && stages.length === 1,
      { commands },
    );
    const pr = proof.github.opened[0];
    proof.expect(
      "Closeout passes with the original finding visible on the PR",
      pr?.body.includes(
        "rulecheck: 1 findings allowed by new baseline entries (high-risk approval before merge)",
      ) === true && pr.body.includes("[format] widgets.txt:1"),
      pr?.body,
    );
    const [item] = await listWorkItemsByStates(proof.store, ["awaiting_input"]);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    proof.expect(
      "The baseline path requires approval before GitHub receives a merge request",
      waiting &&
        risk?.tier === "high" &&
        Bun.deepEquals(risk.paths, [BASELINE]) &&
        (await proof.questions()).some(({ body }) => body.includes("need your approval")) &&
        !proof.github.calls.some(({ path, method }) => method === "PUT" && path.endsWith("/merge")),
      risk,
    );
  },
} satisfies Proof;
