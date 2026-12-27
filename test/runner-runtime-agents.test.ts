import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { agentProgramReady, openRunnerAgents } from "../src/runner-runtime";
import { createFakeAgentProvider } from "../src/plugins";
import { agentRequestFile, programTargets } from "../src/runner-work/provider";
import {
  agentInventory,
  RunnerAgentTargetsSchema,
  RunnerInstalledAgentSchema,
  type RunnerAgentTarget,
} from "../src/runner-protocol";
import type { RunnerPluginAgentTarget } from "../src/runner-protocol/agents";
import { RunnerHeartbeatSchema } from "../src/runner-daemon/work";
import { workspaceSettings } from "./plugin-values";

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
  const program = (agent: string, version: string, id: string, revision = version) => {
    const folder = join(base, "plugin-agents", agent);
    const start = {} as Record<"adapter" | "review", string>;
    mkdirSync(join(folder, revision), { recursive: true });
    for (const [role, bin, link] of [
      ["adapter", "plugin-bin", ".paws-program"],
      ["review", "plugin-review-bin", ".paws-review"],
    ] as const) {
      const source = `#!/usr/bin/env node\n// ${agent} ${role}\n`;
      writeFileSync(join(folder, revision, `${role}.js`), source);
      symlinkSync(`${role}.js`, join(folder, revision, link));
      start[role] = createHash("sha256").update(source).digest("hex");
      mkdirSync(join(base, bin), { recursive: true });
      writeFileSync(join(base, bin, agent), "", { mode: 0o755 });
    }
    symlinkSync(revision, join(folder, "current"));
    return {
      root: join(folder, revision),
      receipt: { request: { id, version, status: "installed", start } },
    };
  };
  const open = (now?: () => number) =>
    openRunnerAgents({
      ...(now ? { now } : {}),
      base,
      requests: join(state, "agent-requests.json"),
      status: join(root, "status.json"),
    });
  const requests = () =>
    JSON.parse(readFileSync(join(state, "agent-requests.json"), "utf8")) as {
      format: number;
      requests: unknown[];
    };
  return { root, base, state, install, point, status, program, open, requests };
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

test("an approved agent forwards only pinned review tools and platform files", () => {
  const runner = host();
  const agents = runner.open();
  const { version, integrity, packages } = plugin;
  const files = { "linux-arm64": "arm/acp.js", "linux-x64": "x64/acp.js" };
  const tool = {
    version,
    integrity,
    packages,
    program: { package: plugin.program.package, command: "dist/review.js" },
  };
  const target = {
    ...plugin,
    agent: "claude",
    program: { ...plugin.program, command: files },
    implementation,
    review: { "linux-x64": tool },
  };
  agents.apply([target]);
  expect(runner.requests().requests).toEqual([
    { ...target, program: { package: plugin.program.package, command: files } },
  ]);
  for (const review of [
    { shell: tool },
    { "linux-x64": { ...tool, integrity: "bad" } },
    { "linux-x64": { ...tool, program: { ...tool.program, command: "../escape" } } },
  ])
    expect(() => agents.apply([{ ...target, review }])).toThrow();
});

test("only an approved agent names a pinned package for each platform", () => {
  const runner = host();
  const agents = runner.open();
  const { version, integrity } = plugin;
  const arm = `sha512-${"E".repeat(86)}==`;
  const names = { "linux-x64": "@acme/cli-x64", "linux-arm64": "@acme/cli-arm64" };
  const target = {
    ...plugin,
    agent: "opencode",
    implementation: { ...implementation, package: "@pmdroid/paws-plugin-opencode" },
    packages: [
      { name: names["linux-x64"], version, integrity },
      { name: names["linux-arm64"], version, integrity: arm },
    ],
    program: { ...plugin.program, package: names, command: "bin/cli" },
  };
  agents.apply([target]);
  expect(runner.requests().requests).toEqual([
    { ...target, program: { package: names, command: "bin/cli" } },
  ]);
  const { implementation: _, ...foreign } = target;
  for (const wrong of [
    { ...foreign, agent: "acme-agent" },
    { ...target, packages: target.packages.slice(0, 1) },
    { ...target, integrity: arm },
    { ...target, program: { ...target.program, package: { "linux-x64": names["linux-x64"] } } },
  ])
    expect(() => agents.apply([wrong])).toThrow();
});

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
  rmSync(folder, { recursive: true });
  runner.status({ [agent]: runner.program(agent, version, id).receipt });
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
    const provider = createFakeAgentProvider(agent, "plugin");
    const approval = { ...implementation, package: `@pmdroid/paws-plugin-${agent}` };
    const approved = new Map([[provider, approval]]);
    const pilot = { approved, forWorkspace: () => ({ resolve: () => provider }) };
    const targets = (enabled = true) => programTargets(pilot, "workspace", [agent], enabled);
    provider.program = { ...plugin, agent };
    expect(targets(false).merge([])).toEqual([]);
    const other = { ...approval, sha256: "b".repeat(64) };
    approved.set(createFakeAgentProvider(agent), other);
    const programs = targets();
    const target = programs.merge([])[0]!;
    expect(target).toMatchObject({ implementation: approval });
    expect(programs.merge([{ ...update, agent }])).toEqual([target]);
    const { id, version } = target;
    const receipt = { agent, target: id, version, status: "current" as const };
    expect(programs.matches({ ...receipt, implementation: approval })).toBe(true);
    expect(programs.matches({ ...receipt, implementation: other })).toBe(false);
    expect(programs.matches({ ...receipt, version: "2.0.0", implementation: approval })).toBe(
      false,
    );
    for (const candidate of [{ ...approval, package: "foreign" }, other]) {
      const program = { ...plugin, agent, implementation: candidate };
      provider.program = program;
      expect(() => targets()).toThrow();
    }
    approved.clear();
    expect(() => targets()).toThrow();
  },
);

test("an agent whose program is wrong leaves the other agents their updates", () => {
  const agents = new Map(
    ["acme-agent", "broken"].map((name) => {
      const provider = createFakeAgentProvider(name, "plugin");
      provider.definition = {
        ...provider.definition,
        settings: workspaceSettings(),
      };
      provider.program = { ...plugin, agent: name };
      return [name, provider];
    }),
  );
  agents.get("broken")!.program = { ...plugin, agent: "broken", version: "latest" };
  const pilot = { forWorkspace: () => ({ resolve: (name: string) => agents.get(name)! }) };
  const names = [...agents.keys()];
  const runner = host();
  runner.open(() => 0).apply(programTargets(pilot, "workspace", names, false).merge([]));
  expect(agentRequestFile(pilot, names)).toBe(
    readFileSync(join(runner.state, "agent-requests.json"), "utf8"),
  );
  expect(agentRequestFile(pilot, ["broken"])).toBeNull();
  expect(
    programTargets(pilot, "workspace", names, false)
      .merge([update])
      .map((target) => target.agent),
  ).toEqual([update.agent, "acme-agent"]);
});

test("a program whose files are gone or changed is not ready, asks for a repair and leaves others ready", () => {
  const runner = host();
  runner.install("codex", "1.0.0");
  runner.point("codex", "1.0.0");
  let time = 0;
  const agents = runner.open(() => time);
  const other = { ...plugin, id: "01KOTHER", agent: "other-agent" };
  agents.apply([plugin, other]);
  const healthy = runner.program(other.agent, other.version, other.id);
  const path = join(runner.state, "agent-requests.json");
  const paths = { base: runner.base, status: join(runner.root, "status.json") };
  const damage: Record<string, (root: string) => void> = {
    "a missing start file": (root) => rmSync(join(root, "adapter.js")),
    "a changed start file": (root) => writeFileSync(join(root, "adapter.js"), "#!changed"),
    "a changed review tool": (root) => writeFileSync(join(root, "review.js"), "#!changed"),
    "a missing launcher": () => rmSync(join(runner.base, "plugin-bin", plugin.agent)),
    "a launcher that cannot run": () =>
      chmodSync(join(runner.base, "plugin-bin", plugin.agent), 0o644),
    "a deleted version folder": (root) => rmSync(root, { recursive: true }),
    "a start file outside the folder": (root) => {
      rmSync(join(root, ".paws-program"));
      symlinkSync("/etc/hostname", join(root, ".paws-program"));
    },
  };
  for (const [what, harm] of Object.entries(damage)) {
    rmSync(join(runner.base, "plugin-agents", plugin.agent), { recursive: true, force: true });
    rmSync(join(runner.base, "plugin-bin", plugin.agent), { force: true });
    const installed = runner.program(plugin.agent, plugin.version, plugin.id);
    runner.status({ [plugin.agent]: installed.receipt, [other.agent]: healthy.receipt });
    const state = (agent: string) => agents.installed()?.find((row) => row.agent === agent);
    expect(state(plugin.agent)?.status).toBe("current");
    writeFileSync(path, "marker");
    time += 60_000;
    agents.apply([plugin, other]);
    expect(readFileSync(path, "utf8")).toBe("marker");

    harm(installed.root);
    expect([what, state(plugin.agent)?.status]).toEqual([what, "installing"]);
    expect(agentProgramReady(plugin, paths)).toBe(false);
    expect(state(other.agent)?.status).toBe("current");
    expect(state("codex")?.status).toBe("current");
    agents.apply([plugin, other]);
    expect(runner.requests().requests).toHaveLength(2);
    writeFileSync(path, "marker");
    time += 59_999;
    agents.apply([plugin, other]);
    expect(readFileSync(path, "utf8")).toBe("marker");
  }
});

test("an interrupted install and a receipt from another request are not ready", () => {
  const runner = host();
  const { receipt } = runner.program(plugin.agent, plugin.version, plugin.id);
  const ready = (request: object) => {
    runner.status({ [plugin.agent]: { request: { ...receipt.request, ...request } } });
    return agentProgramReady(plugin, {
      base: runner.base,
      status: join(runner.root, "status.json"),
    });
  };
  expect(ready({})).toBe(true);
  expect(ready({ status: "installing" })).toBe(false);
  expect(ready({ id: "another" })).toBe(false);
  expect(ready({ version: "9.0.0" })).toBe(false);
  expect(ready({ start: null })).toBe(false);
});

test("a ready package is reported before the built-in of the same agent, and old Paws sees the built-in", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  const target = { ...plugin, agent: "claude", implementation };
  agents.apply([target]);
  const row = { agent: "claude", version: plugin.version, target: plugin.id, implementation };
  const builtin = { agent: "claude", version: "2.0.0", status: "current" } as const;
  expect(agents.installed(true)).toEqual([builtin, { ...row, status: "installing" }]);
  const { version } = implementation;
  runner.status({ claude: runner.program("claude", plugin.version, plugin.id, version).receipt });
  expect(agents.installed(true)).toEqual([{ ...row, status: "current" }, builtin]);
  expect(agentInventory(agents.installed(true)!, false)).toEqual([builtin]);
  rmSync(join(runner.base, "agents", "claude", "2.0.0"), { recursive: true });
  expect(agents.installed(true)).toEqual([{ ...row, status: "current" }]);
});
