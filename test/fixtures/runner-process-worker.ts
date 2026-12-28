import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { executeRunnerCommand } from "../../src/runner-worker";
import { sourceRepository } from "../local/source-repository";

const [root, executionId] = process.argv.slice(2) as [string, string];
const { repository, bundle } = sourceRepository(root);
await executeRunnerCommand({
  job: {
    executionId,
    command: {
      id: "command",
      type: "review",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      generation: 1,
      repository,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      profile: { agent: "claude", model: "fixture-model" },
      account: { accountId: "01J00000000000000000000001", bindingId: "01J00000000000000000000002" },
      prompt: "Start a sandbox",
    },
  },
  repositoryBundle: bundle,
  outputDirectory: join(root, "output"),
  workRoot: join(root, "work"),
  home: join(root, "home"),
  resultsGid: process.getgid!(),
  launch: {
    command: process.execPath,
    args: [
      "--no-env-file",
      fileURLToPath(new URL("../../src/acp/testing/fake-agent.ts", import.meta.url)),
      join(root, "trace.json"),
      join(root, "script.json"),
    ],
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
  },
  answer: async () => ({ answer: "" }),
});
