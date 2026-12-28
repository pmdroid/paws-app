import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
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
import { createFakeAgentProvider } from "../src/plugins";
import {
  agentListText,
  agentTarget,
  readAgentList,
  type RunnerInstalledAgent,
} from "../src/runner-protocol";
import { installedAgent, openRunnerAgents } from "../src/runner-runtime";
import { RunnerHeartbeatSchema } from "../src/runner-daemon/work";
import { agentRequestFile } from "../src/runner-work/provider";
import {
  agentLockfile,
  declaredProgram,
  INTEGRITY,
  listText,
  packaged,
  withReview,
  writeAgentStatus,
  writeInstalledAgent,
} from "./agent-package";
import { workspaceSettings } from "./plugin-values";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function host() {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-agents-"));
  roots.push(root);
  const base = join(root, "opt");
  const requests = join(root, "agent-requests.json");
  const status = join(root, "status.json");
  const paths = { base, status };
  const report = (agents: Record<string, object>, error?: string) =>
    writeAgentStatus(status, agents, error);
  const install = (target: ReturnType<typeof packaged>) =>
    writeInstalledAgent(base, target, "", target.review && "#!review");
  const open = (now?: () => number) =>
    openRunnerAgents({ ...paths, requests, ...(now ? { now } : {}) });
  return { root, base, requests, paths, report, install, open };
}

const claude = withReview(packaged("claude"));
const acme = packaged("acme-agent");
const row = (
  { agent, version, id }: typeof acme,
  status: RunnerInstalledAgent["status"],
  error?: string,
) => ({
  ...{ agent, version, status, target: id },
  ...(error ? { error } : {}),
});

test("the runner writes the list that Paws sent, byte for byte, and reports each agent", () => {
  const runner = host();
  const agents = runner.open();
  expect(agents.installed()).toEqual([]);
  const text = listText(claude, acme);
  agents.apply(text);
  expect(readFileSync(runner.requests, "utf8")).toBe(text);
  expect(statSync(runner.requests).mode & 0o777).toBe(0o600);
  expect(agents.installed()).toEqual([row(claude, "installing"), row(acme, "installing")]);

  runner.report({
    claude: runner.install(claude),
    [acme.agent]: { id: acme.id, status: "installing" },
  });
  expect(agents.installed()).toEqual([row(claude, "current"), row(acme, "installing")]);

  const error = "the registry didn't answer";
  runner.report({ claude: { id: claude.id, status: "failed", error } });
  expect(agents.installed()).toEqual([row(claude, "failed", error), row(acme, "installing")]);
  // Why: The status of an older declaration says nothing about this one.
  runner.report({ claude: { id: "older", status: "failed", error } });
  expect(agents.installed()[0]).toEqual(row(claude, "installing"));
  runner.report({}, "This VM has no agent list from Paws");
  expect(agents.installed().map((agent) => agent.error)).toEqual(
    Array(2).fill("This VM has no agent list from Paws"),
  );
});

test("an answer without a list changes nothing, also after a restart", () => {
  const runner = host();
  runner.open().apply();
  expect(existsSync(runner.requests)).toBe(false);
  const text = listText(claude);
  runner.open().apply(text);
  runner.report({ claude: runner.install(claude) });
  writeFileSync(runner.requests, text);
  const { mtimeMs } = statSync(runner.requests);
  const agents = runner.open();
  agents.apply();
  expect(agents.installed()).toEqual([row(claude, "current")]);
  expect(statSync(runner.requests).mtimeMs).toBe(mtimeMs);
});

test("a missing agent is asked for again every two minutes, and a final failure is not", () => {
  const runner = host();
  let time = 0;
  const text = listText(acme);
  runner.open(() => time).apply(text);
  const agents = runner.open(() => time);
  const asks = (advance: number) => {
    time += advance;
    const { ino } = statSync(runner.requests);
    agents.apply();
    expect(readFileSync(runner.requests, "utf8")).toBe(text);
    return statSync(runner.requests).ino !== ino;
  };
  // Why: Paws no longer sends the list, so a restarted runner asks with its own file.
  expect(asks(0)).toBe(true);
  expect(asks(119_999)).toBe(false);
  expect(asks(1)).toBe(true);
  runner.report({ [acme.agent]: { id: acme.id, status: "failed", error: "No answer" } });
  expect(asks(120_000)).toBe(true);
  const final = { id: acme.id, status: "failed", error: "Integrity check failed", final: true };
  runner.report({ [acme.agent]: final });
  expect(asks(240_000)).toBe(false);
  runner.report({ [acme.agent]: runner.install(acme) });
  expect(asks(240_000)).toBe(false);
});

test("a list that names anything but checked npm packages is refused before it is written", () => {
  const runner = host();
  const { id: _id, ...declared } = acme;
  const { program } = declared;
  const bad: [string, object][] = [
    ["a shell command", { program: { ...program, command: "node dist/acp.js" } }],
    ["a path out of the package", { program: { ...program, command: "../codex/x.js" } }],
    ["an absolute path", { program: { ...program, command: "/bin/sh" } }],
    ["too many limit phrases", { program: { ...program, limitPhrases: Array(9).fill("limit") } }],
    ["an environment", { program: { ...program, env: { GH_TOKEN: "x" } } }],
    [
      "a build for one platform",
      { program: { ...program, package: { "linux-x64": "@acme/acp" } } },
    ],
    ["another version", { version: "2.0.0" }],
    ["a review tool without its package", { review: { package: "@acme/tool", command: "x" } }],
    ["a lockfile without the program", { lockfile: agentLockfile({ "@acme/review": "1.0.0" }) }],
    ["a checksum of another kind", { lockfile: declared.lockfile.replaceAll("sha512-", "sha1-") }],
    [
      "a package from an address",
      { lockfile: declared.lockfile.replaceAll('"",{}', '"https://npm.example/",{}') },
    ],
  ];
  const text = (target: object) =>
    JSON.stringify({ format: 1, agents: [{ ...declared, id: acme.id, ...target }] });
  runner.open().apply(text({}));
  rmSync(runner.requests);
  for (const [what, change] of bad) {
    expect(() => agentTarget({ ...declared, ...change }), what).toThrow();
    expect(() => runner.open().apply(text(change)), what).toThrow();
  }
  expect(() => readAgentList(JSON.stringify({ format: 1, agents: [acme, acme] }))).toThrow();
  expect(existsSync(runner.requests)).toBe(false);
});

test("a list keeps eight agents, and its text fits what a heartbeat and the installer take", () => {
  const packages = Object.fromEntries(
    Array.from({ length: 350 }, (_, at) => [`@acme/${"p".repeat(20)}-${at}`, "1.0.0"]),
  );
  const lockfile = agentLockfile({ "@acme/acp": "1.0.0", ...packages });
  expect(lockfile).toContain(INTEGRITY);
  const many = Array.from({ length: 10 }, (_, at) =>
    agentTarget({ ...declaredProgram(`acme-${at}`), lockfile }),
  );
  const text = agentListText(many);
  expect(readAgentList(text)).toEqual(many.slice(0, 8));
  const leases = [{ runId: "run-1", generation: 1, expiresAt: 1234 }];
  const reply = RunnerHeartbeatSchema.parse({ leases, fenced: [], agents: text });
  expect(reply).toMatchObject({ leases, agents: text });
  const wrong = RunnerHeartbeatSchema.parse({ leases, fenced: [], agents: [acme] });
  expect(wrong.leases).toEqual(leases);
  expect(wrong.agents).toBeUndefined();
});

test("an agent that can't launch leaves the other agents on the list of a snapshot", () => {
  const provider = (name: string, secret = false) => {
    const made = createFakeAgentProvider(name, "plugin");
    const settings = workspaceSettings();
    return {
      ...made,
      definition: {
        ...made.definition,
        settings: secret
          ? { ...settings, secrets: [{ id: "key", credentialKind: "api-token", label: "Key" }] }
          : settings,
      },
      program: declaredProgram(name, "1.0.0", true),
    };
  };
  const text = agentRequestFile([provider("zeta"), provider("secret", true), provider("acme")]);
  expect(readAgentList(text!).map(({ agent }) => agent)).toEqual(["acme", "zeta"]);
  expect(agentRequestFile([provider("secret", true)])).toBeNull();
});

test("a program whose files are gone or changed is not ready, and the others stay ready", () => {
  const runner = host();
  const target = withReview(acme);
  const folder = join(runner.base, "plugin-agents", target.agent);
  const damage: Record<string, () => void> = {
    "a missing start file": () => rmSync(join(folder, "acp.js")),
    "a changed start file": () => writeFileSync(join(folder, "acp.js"), "#!changed"),
    "a changed review tool": () => writeFileSync(join(folder, "review"), "#!changed"),
    "a missing launcher": () => rmSync(join(runner.base, "plugin-bin", target.agent)),
    "a launcher that cannot run": () =>
      chmodSync(join(runner.base, "plugin-bin", target.agent), 0o644),
    "a deleted folder": () => rmSync(folder, { recursive: true }),
    "a missing record": () => rmSync(join(folder, ".paws-agent.json")),
    "a record of another declaration": () =>
      writeFileSync(join(folder, ".paws-agent.json"), JSON.stringify(acme)),
    "a start file outside the folder": () => {
      rmSync(join(folder, ".paws-program"));
      symlinkSync("/etc/hostname", join(folder, ".paws-program"));
    },
  };
  const agents = runner.open();
  agents.apply(listText(target, claude));
  const other = runner.install(claude);
  for (const [what, harm] of Object.entries(damage)) {
    rmSync(folder, { recursive: true, force: true });
    rmSync(join(runner.base, "plugin-bin", target.agent), { force: true });
    runner.report({ [target.agent]: runner.install(target), claude: other });
    expect(agents.installed().map(({ status }) => status)).toEqual(["current", "current"]);
    harm();
    expect(
      agents.installed().map(({ status }) => status),
      what,
    ).toEqual(["installing", "current"]);
    expect(installedAgent(target.agent, runner.paths), what).toBeNull();
  }
});

test("only a finished install of the recorded declaration is started", () => {
  const runner = host();
  mkdirSync(runner.base, { recursive: true });
  const done = runner.install(acme);
  const found = (change: object) => {
    runner.report({ [acme.agent]: { ...done, ...change } });
    return installedAgent(acme.agent, runner.paths);
  };
  expect(found({})).toEqual(acme);
  expect(found({ status: "installing" })).toBeNull();
  expect(found({ id: "another" })).toBeNull();
  expect(found({ start: undefined })).toBeNull();
  expect(found({ start: { program: "a".repeat(64) } })).toBeNull();
  expect(installedAgent("missing", runner.paths)).toBeNull();
});
