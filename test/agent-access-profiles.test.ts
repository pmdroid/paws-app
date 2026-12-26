import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountAgentEnv, agentAccessProfile, minimalAgentEnv } from "../src/acp";
import { publishRunnerJob } from "../src/runner-execution";
import { RunnerCommandSchema, RunnerPluginAgentTargetSchema } from "../src/runner-protocol";
import { runRunnerWorker } from "../src/runner-worker";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "paws-access-"));
  roots.push(root);
  return root;
}

const integrity = `sha512-${"D".repeat(86)}==`;
function packaged(agent: string, args: readonly string[]) {
  const version = "1.0.0";
  return {
    id: "program-1",
    agent,
    version,
    integrity,
    nativeVersion: null,
    packages: [{ name: "@acme/acp", version, integrity }],
    program: {
      package: "@acme/acp",
      command: "dist/acp.js",
      args: [...args],
      limitPhrases: [],
      restoresSessions: false,
    },
    implementation: {
      kind: "package" as const,
      package: `@pmdroid/paws-plugin-${agent}`,
      version,
      sha256: "a".repeat(64),
    },
  };
}
const agents = [
  ["claude", "ANTHROPIC_API_KEY", []],
  ["codex", "OPENAI_API_KEY", []],
  ["opencode", "OPENROUTER_API_KEY", ["acp"]],
] as const;

test.each(agents)("%s gets the host's plain settings and only its own key", (agent, variable) => {
  const home = directory();
  mkdirSync(join(home, ".paws"));
  writeFileSync(
    join(home, ".paws/api-key.json"),
    JSON.stringify({ kind: "api_key", agent, key: "sk-own" }),
  );
  const host = {
    HOME: home,
    PATH: "/usr/bin",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    ANTHROPIC_API_KEY: "host",
    OPENAI_API_KEY: "host",
    OPENROUTER_API_KEY: "host",
    CLAUDE_CODE_OAUTH_TOKEN: "host",
    SSH_AUTH_SOCK: "/run/agent",
  };
  expect({ ...minimalAgentEnv(host), ...accountAgentEnv(agent, home) }).toEqual({
    HOME: home,
    PATH: "/usr/bin",
    [variable]: "sk-own",
  });
});

test("a package cannot name a variable or a folder", () => {
  const target = packaged("claude", []);
  expect(RunnerPluginAgentTargetSchema.safeParse(target).success).toBe(true);
  for (const extra of [{ env: { GH_TOKEN: "x" } }, { folders: [".ssh"] }, { variables: ["X"] }]) {
    const program = { ...target.program, ...extra };
    expect(RunnerPluginAgentTargetSchema.safeParse({ ...target, program }).success).toBe(false);
  }
  for (const agent of ["toString", "sample-agent"])
    expect(agentAccessProfile(agent)).toBeUndefined();
});

function install(root: string, target: ReturnType<typeof packaged>) {
  const { agent, id, version } = target;
  const folder = join(root, "opt/plugin-agents", agent);
  const source = "#!/usr/bin/env node\n";
  mkdirSync(join(folder, version), { recursive: true });
  mkdirSync(join(root, "opt/plugin-bin"), { recursive: true });
  writeFileSync(join(folder, version, "acp.js"), source);
  symlinkSync("acp.js", join(folder, version, ".paws-program"));
  symlinkSync(version, join(folder, "current"));
  writeFileSync(join(root, "opt/plugin-bin", agent), "", { mode: 0o755 });
  const start = { adapter: createHash("sha256").update(source).digest("hex") };
  const request = { id, version, status: "installed", start };
  writeFileSync(
    join(root, "status.json"),
    JSON.stringify({ format: 1, agents: { [agent]: { request } } }),
  );
}

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each(agents)(
  "a %s package that asks for another argument is refused before it starts",
  async (agent, _variable, args) => {
    for (const [asked, refusal] of [
      [[...args, "--dangerously-skip-permissions"], "asks for more than Paws allows"],
      [args, "Plugin agent sign-in unavailable"],
    ] as const) {
      const root = directory();
      const uid = process.getuid!();
      const gid = process.getgid!();
      const spool = { root: join(root, "spool"), runnerUid: uid, agentGid: gid };
      const results = { root: join(root, "results"), agentUid: uid, resultsGid: gid };
      for (const [path, mode] of [
        [spool.root, 0o750],
        [results.root, 0o770],
      ] as const) {
        mkdirSync(path);
        chmodSync(path, mode);
      }
      const target = packaged(agent, asked);
      install(root, target);
      const now = Date.now();
      const executionId = "01J0000000000000000000TRN0";
      const command = RunnerCommandSchema.parse({
        id: "work-1",
        type: "run",
        runnerId: "box",
        workspaceId: "ws",
        runId: "run",
        itemId: "item",
        generation: 1,
        issuedAt: now,
        expiresAt: now + 60_000,
        repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
        account: { accountId: "account", bindingId: "binding" },
        profile: { agent, model: null },
        provider: {
          providerId: agent,
          implementationVersion: target.version,
          implementation: target.implementation,
          runnerIntegrationId: "plugin",
          program: target,
          settingsSnapshotId: "a".repeat(64),
        },
        prompt: "Implement the issue",
      });
      if (command.type !== "run") throw new Error("Expected a run");
      const repositoryBundle = join(root, "source.bundle");
      writeFileSync(repositoryBundle, "bundle", { mode: 0o600 });
      publishRunnerJob(spool, { executionId, command }, { repositoryBundle });
      const home = join(root, "home");
      mkdirSync(home, { mode: 0o700 });
      const result = await runRunnerWorker({
        executionId,
        spool,
        results,
        home,
        workRoot: join(root, "work"),
        pluginInstallation: { base: join(root, "opt"), status: join(root, "status.json") },
      });
      expect(result.run.errorMessage).toContain(refusal);
      expect(result.run.agentExited).toBe(false);
    }
  },
);
