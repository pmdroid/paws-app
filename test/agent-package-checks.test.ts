import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishRunnerJob, runnerAgentCredentials } from "../src/runner-execution";
import { RunnerCommandSchema } from "../src/runner-protocol";
import { runRunnerWorker } from "../src/runner-worker";
import { installPackage, packaged, withReview } from "./agent-package";
import { serverIdentity } from "./local/runner-daemon";
import { RUNNER_ACCOUNT } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const EXECUTION = "01J0000000000000000000TRN0";
const linux = process.platform === "linux" && process.getuid?.() !== 0;
const resets = 1_900_000_000;
const answers = {
  claude: {
    usage_report: {
      rate_limits: {
        limits: [{ kind: "session", percent: 40, resets_at: new Date(resets * 1000) }],
      },
    },
  },
  codex: {
    id: 2,
    result: {
      rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: resets } },
    },
  },
};
const tool = (answer: unknown) => `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "auth status") console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
else if (args !== "login status") console.log(${JSON.stringify(JSON.stringify(answer))});
`;

async function check(
  agent: "claude" | "codex",
  type: "login_check" | "probe",
  reviewTool?: string,
) {
  const root = mkdtempSync(join(tmpdir(), "paws-package-check-"));
  roots.push(root);
  const uid = process.getuid!();
  const gid = process.getgid!();
  const spool = { root: join(root, "spool"), runnerUid: uid, agentGid: gid };
  const results = { root: join(root, "results"), agentUid: uid, resultsGid: gid };
  const home = join(root, "home");
  for (const [path, mode] of [
    [spool.root, 0o750],
    [results.root, 0o770],
    [home, 0o700],
  ] as const) {
    mkdirSync(path);
    chmodSync(path, mode);
  }
  const target = withReview(packaged(agent));
  installPackage(root, target, reviewTool);
  writeFileSync(
    join(root, "script.json"),
    JSON.stringify({ model: "model-a", models: ["model-a", "model-b"], steps: [{ type: "end" }] }),
  );
  const key = JSON.stringify({ kind: "api_key", agent, key: "sk-own" });
  runnerAgentCredentials(home).write(RUNNER_ACCOUNT, agent, [
    { path: ".paws/api-key.json", data: Buffer.from(key).toString("base64") },
  ]);
  const now = Date.now();
  const command = RunnerCommandSchema.parse({
    id: "check-1",
    type,
    runnerId: "box",
    workspaceId: "ws",
    issuedAt: now,
    expiresAt: now + 60_000,
    account: RUNNER_ACCOUNT,
    agentPackage: target,
    ...(type === "probe" ? { profile: { agent, model: null } } : { agent }),
  });
  if (command.type !== "probe" && command.type !== "login_check")
    throw new Error("Expected a check");
  const credentials = { certificate: (await serverIdentity(join(root, "keys"))).cert };
  publishRunnerJob(spool, { executionId: EXECUTION, command, credentials });
  return runRunnerWorker({
    home,
    workRoot: join(root, "work"),
    executionId: EXECUTION,
    spool,
    results,
    pluginInstallation: { base: join(root, "opt"), status: join(root, "status.json") },
  });
}

test.skipIf(!linux).each(["claude", "codex"] as const)(
  "a %s package checks its sign-in, limits and models with its own programs",
  async (agent) => {
    const [read, silent, missing, probe] = await Promise.all([
      check(agent, "login_check", tool(answers[agent])),
      check(agent, "login_check", tool({ type: "other" })),
      check(agent, "login_check"),
      check(agent, "probe"),
    ]);
    expect(read.run.errorMessage).toBeUndefined();
    expect(read.login).toMatchObject({ agent, authenticated: true });
    expect(read.run.agentLimits).toMatchObject([
      { window: "5-hour", usedPercent: 40, resetsAt: resets * 1000 },
    ]);
    // Invariant: Limits that couldn't be read are left out. They are never sent as free or used up.
    for (const unknown of [silent, missing]) {
      expect(unknown.login).toMatchObject({ agent, authenticated: true });
      expect(unknown.run.agentLimits).toBeUndefined();
    }
    expect(probe.run.errorMessage).toBeUndefined();
    expect(JSON.stringify(probe.run)).toContain("model-b");
  },
);
