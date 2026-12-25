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
import type { RunnerAgentTarget } from "../src/runner-protocol";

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
  runner.status({
    claude: { request: { id: update.id, version: "2.1.0", status: "installed" } },
  });
  expect(agents.installed()).toEqual([{ agent: "claude", version: "2.1.0", status: "current" }]);
});

test("a target that is not a valid catalog version or integrity is refused", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  expect(() => agents.apply([{ ...update, version: "latest" }])).toThrow();
  expect(() => readFileSync(join(runner.state, "agent-requests.json"))).toThrow();
  for (const target of [
    { ...update, integrity: "sha1-abc" },
    { ...update, agent: "left-pad" },
    { ...update, integrity: null },
    { ...update, packages: [] },
  ]) {
    agents.apply([target]);
    expect(runner.requests().requests).toEqual([]);
    expect(agents.installed()).toContainEqual(
      expect.objectContaining({ agent: target.agent, status: "failed", target: update.id }),
    );
  }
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

const plugin = {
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

test("a plugin agent's package and command reach the installer, and it is current only with this target's receipt and its launcher", () => {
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
  const row = { agent: "acme-agent", version: "1.0.0" };
  const installing = (target: string) => ({ ...row, status: "installing" as const, target });
  const current = { ...row, status: "current" as const };
  expect(agents.installed()).toContainEqual(installing(plugin.id));
  mkdirSync(join(runner.base, "plugin-agents", "acme-agent", "1.0.0"), { recursive: true });
  symlinkSync("1.0.0", join(runner.base, "plugin-agents", "acme-agent", "current"));
  runner.status({ "acme-agent": { request: { ...row, id: plugin.id, status: "installed" } } });
  expect(agents.installed()).toContainEqual(installing(plugin.id));
  mkdirSync(join(runner.base, "plugin-bin"));
  writeFileSync(join(runner.base, "plugin-bin", "acme-agent"), "#!/bin/sh\n");
  expect(agents.installed()).toContainEqual(current);
  expect(agents.installed()).not.toContainEqual(installing(plugin.id));
  agents.apply([update, { ...plugin, id: "01KPLUGINNEW" }]);
  expect(agents.installed()).toContainEqual(installing("01KPLUGINNEW"));
  expect(agents.installed()).not.toContainEqual(current);
  agents.apply([update, plugin]);
  runner.status({ "acme-agent": { request: null } });
  expect(agents.installed()).not.toContainEqual(current);
});

test("a plugin target with a shell command, a path out of its package or a built-in name gets a failed row, and its siblings still go to the installer", () => {
  const runner = host();
  runner.install("claude", "2.0.0");
  runner.point("claude", "2.0.0");
  const agents = runner.open();
  for (const target of [
    { ...plugin, program: { ...plugin.program, command: "node dist/acp.js" } },
    { ...plugin, program: { ...plugin.program, command: "../codex/x.js" } },
    { ...plugin, program: { ...plugin.program, command: "/bin/sh" } },
    { ...plugin, program: { ...plugin.program, limitPhrases: Array(9).fill("limit reached") } },
    { ...plugin, integrity: `sha512-${"E".repeat(86)}==` },
    { ...plugin, agent: "codex" },
  ]) {
    agents.apply([update, target]);
    expect(runner.requests().requests).toEqual([update]);
    expect(agents.installed()).toContainEqual(
      expect.objectContaining({ agent: target.agent, status: "failed", target: plugin.id }),
    );
  }
  agents.apply([update]);
  expect(agents.installed()).not.toContainEqual(expect.objectContaining({ status: "failed" }));
});

test("at most five plugins are taken, and a batch the runner cannot take keeps the forwarded targets", () => {
  const runner = host();
  for (const agent of ["claude", "codex", "opencode"]) {
    runner.install(agent, "1.0.0");
    runner.point(agent, "1.0.0");
  }
  const agents = runner.open();
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...plugin,
      id: `01KPLUGIN${index}`,
      agent: `acme-${index}`,
    }));
  const batch = [{ ...update, agent: "codex" }, { ...update, agent: "opencode" }, update];
  agents.apply([...batch, ...many(5)]);
  expect(agents.installed()!.length).toBeLessThanOrEqual(16);
  for (const refused of [many(6), "not a list", Array(17).fill(update)])
    expect(() => agents.apply(refused)).toThrow();
  expect(runner.requests().requests).toHaveLength(8);
});

test("a refused request for the version already current is reported as failed", () => {
  const runner = host();
  runner.install("claude", "2.1.0");
  runner.point("claude", "2.1.0");
  const agents = runner.open();
  agents.apply([update]);
  expect(agents.installed()).toEqual([{ agent: "claude", version: "2.1.0", status: "current" }]);
  const error =
    "Coding agent claude 2.1.0 was not installed: its integrity is not the one Paws sent";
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
});
