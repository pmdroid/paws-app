import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunnerAgents } from "../src/runner-runtime";
import { generateKeyPairSync } from "node:crypto";
import { writeExperimentalSettings } from "../src/config";
import { createFakeAgentProvider } from "../src/plugins";
import { programTargets } from "../src/runner-work/provider";
import {
  agentInventory,
  RunnerAgentTargetsSchema,
  RunnerInstalledAgentSchema,
  ProviderLaunchRefSchema,
  signRunnerCommand,
  verifyRunnerCommand,
  type RunnerCommand,
  type RunnerAgentTarget,
} from "../src/runner-protocol";
import type { RunnerPluginAgentTarget } from "../src/runner-protocol/agents";
import { RunnerHeartbeatSchema } from "../src/runner-daemon/work";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function host() {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-agents-"));
  roots.push(root);
  const base = join(root, "opt");
  const state = join(root, "state");
  mkdirSync(state);
  const install = (agent: string, ...versions: string[]) => {
    for (const version of versions)
      mkdirSync(join(base, "agents", agent, version), { recursive: true });
  };
  const point = (agent: string, version: string) => {
    rmSync(join(base, "agents", agent, "current"), { force: true });
    symlinkSync(version, join(base, "agents", agent, "current"));
  };
  const status = (agents: unknown) =>
    writeFileSync(join(root, "status.json"), JSON.stringify({ format: 1, agents }));
  const open = () =>
    openRunnerAgents({
      base,
      requests: join(state, "agent-requests.json"),
      status: join(root, "status.json"),
    });
  const requests = () =>
    JSON.parse(readFileSync(join(state, "agent-requests.json"), "utf8")) as {
      format: number;
      requests: unknown[];
    };
  return { root, base, state, install, point, status, open, requests };
}

const update: RunnerAgentTarget = {
  id: "01KUPDATE",
  agent: "claude",
  version: "2.1.0",
  integrity: `sha512-${"B".repeat(86)}==`,
  nativeVersion: "2.1.0",
  packages: [
    {
      name: "@anthropic-ai/claude-agent-sdk",
      version: "2.1.0",
      integrity: `sha512-${"C".repeat(86)}==`,
    },
  ],
};

test("a host without installed agents reports none", () => {
  const runner = host();
  expect(runner.open().installed()).toBeUndefined();
});

test("the heartbeat reports each agent's current version", () => {
  const runner = host();
  runner.install("claude", "2.0.0", "1.8.0");
  runner.point("claude", "2.0.0");
  runner.install("codex", "0.9.0");
  runner.point("codex", "0.9.0");
  runner.install("grok", "1.0.0");
  runner.point("grok", "1.0.0");
  runner.status({ claude: { previous: "1.8.0", request: null }, codex: { previous: "0.1.0" } });
  expect(runner.open().installed()).toEqual([
    { agent: "claude", version: "2.0.0", status: "current" },
    { agent: "codex", version: "0.9.0", status: "current" },
  ]);
});

test("only the versions Paws sent are forwarded to the installer, and its progress is reported", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  agents.apply([update]);
  expect(runner.requests()).toEqual({ format: 1, requests: [update] });
  expect(statSync(join(runner.state, "agent-requests.json")).mode & 0o777).toBe(0o600);
  expect(agents.installed()).toContainEqual({
    agent: "claude",
    version: "2.1.0",
    status: "installing",
    target: update.id,
  });

  runner.status({
    claude: { request: { id: update.id, version: "2.1.0", status: "waiting", sessions: 2 } },
  });
  expect(agents.installed()).toContainEqual({
    agent: "claude",
    version: "2.1.0",
    status: "waiting",
    target: update.id,
    sessions: 2,
  });

  const error =
    "Coding agent claude 2.1.0 was not installed: npm's integrity is not the one Paws sent";
  runner.status({
    claude: { request: { id: update.id, version: "2.1.0", status: "failed", error } },
  });
  expect(agents.installed()).toContainEqual({
    agent: "claude",
    version: "2.1.0",
    status: "failed",
    target: update.id,
    error,
  });

  runner.status({
    claude: { request: { id: "01KOLDER", version: "2.1.0", status: "failed", error } },
  });
  expect(agents.installed()).toContainEqual(expect.objectContaining({ status: "installing" }));

  runner.install("claude", "2.1.0");
  runner.point("claude", "2.1.0");
  const request = { id: update.id, version: update.version, status: "failed", error } as const;
  runner.status({ claude: { request } });
  const { id: target, ...failure } = request;
  expect(agents.installed()).toContainEqual({ agent: update.agent, target, ...failure });
  runner.status({
    claude: { request: { id: update.id, version: "2.1.0", status: "installed" } },
  });
  expect(agents.installed()).toEqual([{ agent: "claude", version: "2.1.0", status: "current" }]);
  expect(agents.installed(true)?.[0]?.implementation).toEqual({
    kind: "builtin",
    integrity: update.integrity,
  });
});

test("a target that is not a valid catalog version or integrity is refused", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  for (const target of [
    { ...update, integrity: "sha1-abc" },
    { ...update, version: "latest" },
    { ...update, agent: "left-pad" },
    { ...update, integrity: null },
    { ...update, packages: [] },
  ])
    expect(() => agents.apply([target as RunnerAgentTarget])).toThrow();
  expect(() => readFileSync(join(runner.state, "agent-requests.json"))).toThrow();
});

test("the request file is written once per change, and again after a restart", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const path = join(runner.state, "agent-requests.json");
  const agents = runner.open();
  agents.apply([update]);
  writeFileSync(path, "marker");
  agents.apply([update]);
  expect(readFileSync(path, "utf8")).toBe("marker");
  runner.open().apply([update]);
  expect(runner.requests().requests).toEqual([update]);
  agents.apply([]);
  expect(runner.requests().requests).toEqual([]);
});

const plugin: RunnerPluginAgentTarget = {
  id: "01KPLUGIN",
  agent: "acme-agent",
  version: "1.0.0",
  integrity: `sha512-${"D".repeat(86)}==`,
  nativeVersion: null,
  packages: [
    { name: "@acme/acp-agent", version: "1.0.0", integrity: `sha512-${"D".repeat(86)}==` },
  ],
  program: {
    package: "@acme/acp-agent",
    command: "dist/acp.js",
    args: ["--acp"],
    limitPhrases: ["monthly quota used up"],
    restoresSessions: false,
  },
};

test("a plugin agent's package and command reach the installer, and its first install is reported", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  agents.apply([update, plugin]);
  const { program, ...forwarded } = plugin;
  expect(runner.requests().requests).toEqual([
    update,
    { ...forwarded, program: { package: program.package, command: program.command } },
  ]);
  const { agent, id, version } = plugin;
  const pending = { agent, version, status: "installing", target: id } as const;
  expect(agents.installed()).toContainEqual(pending);
  const folder = join(runner.base, "plugin-agents", agent);
  mkdirSync(join(folder, version), { recursive: true });
  symlinkSync(version, join(folder, "current"));
  expect(agents.installed()).toContainEqual(pending);
  runner.status({ [agent]: { request: { id, version, status: "installed" } } });
  expect(agents.installed()).toContainEqual(pending);
  mkdirSync(join(runner.base, "plugin-bin"));
  writeFileSync(join(runner.base, "plugin-bin", plugin.agent), "", { mode: 0o755 });
  expect(agents.installed()).toContainEqual({ agent, version, status: "current", target: id });
});

test("a plugin target with a shell command, a path out of its package or a built-in name is refused", () => {
  const agents = host().open();
  for (const target of [
    { ...plugin, program: { ...plugin.program, command: "node dist/acp.js" } },
    { ...plugin, program: { ...plugin.program, command: "../codex/x.js" } },
    { ...plugin, program: { ...plugin.program, command: "/bin/sh" } },
    { ...plugin, program: { ...plugin.program, limitPhrases: Array(9).fill("limit reached") } },
    { ...plugin, integrity: `sha512-${"E".repeat(86)}==` },
    { ...plugin, agent: "codex" },
  ])
    expect(() => agents.apply([target])).toThrow();
});

test("at most five plugins are taken, so the inventory always fits the heartbeat", () => {
  const runner = host();
  for (const agent of ["claude", "codex", "opencode"]) {
    runner.install(agent, "1.0.0");
    runner.point(agent, "1.0.0");
  }
  const agents = runner.open();
  const many = (length: number) =>
    Array.from({ length }, (_, i) => ({ ...plugin, id: "p" + i, agent: "acme-" + i }));
  expect(() => agents.apply(many(6))).toThrow();
  const leases = [{ runId: "run-1", generation: 1, expiresAt: 1234 }];
  for (const batch of [
    many(6),
    many(5).map((t) => ({
      ...t,
      packages: [t.packages[0], ...Array(63).fill({ ...t.packages[0], name: "a".repeat(200) })],
    })),
  ]) {
    const reply = RunnerHeartbeatSchema.parse({ leases, fenced: [], agents: batch });
    expect(reply.leases).toEqual(leases);
    expect(reply.agents).toBeUndefined();
  }
  const builtin = (agent: string) => ({ ...update, agent });
  agents.apply([builtin("codex"), builtin("opencode"), update, ...many(5)]);
  expect(agents.installed()!.length).toBeLessThanOrEqual(16);
});

const implementation = {
  kind: "package" as const,
  package: "@pmdroid/paws-plugin-claude",
  version: "0.2.0",
  sha256: "a".repeat(64),
};
const changed = { ...implementation, sha256: "b".repeat(64) };

test("the runner reports only old inventory until Paws requests implementation receipts", () => {
  expect(RunnerAgentTargetsSchema.parse([update])).toEqual([update]);
  const { agent, version, integrity } = update;
  const old = { agent, status: "current" as const, version };
  expect(RunnerInstalledAgentSchema.parse(old)).toEqual(old);
  const rows = [
    { ...old, implementation: { kind: "builtin" as const, integrity } },
    { ...old, target: "pkg", implementation },
  ];
  expect(agentInventory(rows, false)).toEqual([old]);
  expect(agentInventory(rows, true).map((r) => RunnerInstalledAgentSchema.parse(r))).toEqual(rows);
});

test.each(["claude", "codex", "opencode"])(
  "only an approved %s package reaches a capable runner",
  async (agent) => {
    const { root: home } = host();
    await writeExperimentalSettings(home, { pluginSystem: true });
    const provider = createFakeAgentProvider(agent, "plugin");
    const approval = { ...implementation, package: `@pmdroid/paws-plugin-${agent}` };
    const approved = new Map([[provider, approval]]);
    const pilot = { home, approved, forWorkspace: () => ({ resolve: () => provider }) };
    const targets = (enabled = true) => programTargets(pilot, "workspace", [agent], enabled);
    provider.program = { ...plugin, agent };
    expect(targets(false)).toEqual([]);
    expect(targets()[0]?.implementation).toEqual(approval);
    for (const candidate of [
      { ...approval, package: "foreign" },
      { ...approval, sha256: changed.sha256 },
    ]) {
      const program = { ...plugin, agent, implementation: candidate };
      provider.program = program;
      expect(() => targets()).toThrow();
    }
    approved.clear();
    expect(() => targets()).toThrow();
  },
);

test("a signed package command needs the exact receipt and cannot switch on redelivery", () => {
  const provider = ProviderLaunchRefSchema.parse({
    providerId: update.agent,
    implementationVersion: implementation.version,
    implementation,
    runnerIntegrationId: "plugin",
    program: { ...plugin, agent: update.agent, implementation },
    settingsSnapshotId: "0".repeat(64),
  });
  const command: Extract<RunnerCommand, { type: "run" }> = {
    id: "job",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "run",
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: 1000,
    repository: {
      owner: "org",
      repo: "repo",
      remoteUrl: "https://github.com/org/repo.git",
      baseSha: "f".repeat(40),
    },
    profile: { agent: update.agent, model: null },
    account: { accountId: "account", bindingId: "binding" },
    prompt: "work",
    provider,
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const receipt = {
    agent: update.agent,
    version: plugin.version,
    target: plugin.id,
    status: "current" as const,
  };
  const claims = new Set<string>();
  function verify(pin?: typeof implementation, payload = command) {
    const signed = signRunnerCommand({ keyId: "key", privateKey, command: payload });
    return verifyRunnerCommand(
      { ...signed, credential: { version: 1, sealed: "YWJj" } },
      {
        trustedKeys: new Map([["key", publicKey]]),
        runnerId: "runner",
        workspaceId: "workspace",
        now: 2,
        providerBindings: [],
        installedPrograms: [{ ...receipt, implementation: pin }],
        claimCommand: (id) => !claims.has(id) && !!claims.add(id),
      },
    );
  }
  expect(verify().ok).toBe(false);
  expect(verify(changed).ok).toBe(false);
  expect(verify({ ...implementation, version: "0.2.1" }).ok).toBe(false);
  expect(verify(implementation).ok).toBe(true);
  expect(verify(undefined, { ...command, provider: undefined })).toEqual({
    ok: false,
    reason: "replayed",
  });
});
