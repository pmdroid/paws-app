import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createCloseoutSession,
  RULECHECK_REUSED,
  trustedRulecheckPass,
  workspacePolicyFiles,
} from "../src/closeout-spec";
import type { AgentCloseoutEvent } from "../src/db";
import { reusableRulecheck, withRulecheck } from "../src/loop/incomplete-report";
import { turnPasses } from "../src/loop/turn-passes";
import * as probes from "../src/closeout-spec/run/probe";
import { ulid } from "../src/core";
import { RunnerJobSchema } from "../src/runner-execution";
import { executeRunnerCommand } from "../src/runner-worker";
import { RUNNER_ACCOUNT, signInRunnerAccount } from "./runner-account-home";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FINDINGS = JSON.stringify({
  findings: [
    { path: "src/a.ts", line: 3, column: 1, ruleId: "R", remediation: "Use waitFor." },
    { path: "src/b.ts", line: 9, column: 5, ruleId: "R", remediation: "Use waitFor." },
  ],
});

function setup(rules: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), "closeout-rulecheck-test-"));
  roots.push(root);
  const repo = join(root, "repo");
  const log = join(root, "order.log");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["sh", "-c", "echo test >> ${log}"], timeoutSeconds: 30 }
`,
  );
  if (rules !== undefined) {
    mkdirSync(join(repo, ".rulecheck", "rules"), { recursive: true });
    writeFileSync(join(repo, ".rulecheck", "rules", "rule"), rules);
  }
  git("add", "-A");
  git("commit", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const bin = (name: string, version: string, exit = 0, stdout = '{"findings":[]}') => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, "rulecheck"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "rulecheck ${version}"; exit 0; fi
echo "rulecheck $(cat "$3/.rulecheck/rules/rule") $*" >> ${log}
echo "stderr from ${version}" >&2
echo '${stdout}'
exit ${exit}
`,
    );
    chmodSync(join(dir, "rulecheck"), 0o755);
    return dir;
  };
  const report = async (options: { mise?: string[]; system?: string }) => {
    const gitDir = dirname(Bun.which("git")!);
    const session = createCloseoutSession(repo, {
      policy: async () => workspacePolicyFiles(repo),
      builtinRulecheck: true,
      runtimeBinPaths: options.mise,
      basePath: [options.system ?? join(root, "none"), gitDir, "/bin"].join(delimiter),
    });
    return JSON.parse(await session.runRemaining("shadow"));
  };
  const order = () =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { root, repo, git, bin, report, order, log };
}

test("the Closeout session runs no Rulecheck when main has no rules", async () => {
  const { bin, report, order, git, repo } = setup(undefined);
  mkdirSync(join(repo, ".rulecheck", "rules"), { recursive: true });
  writeFileSync(join(repo, ".rulecheck", "rules", "rule"), "head-rule");
  git("add", "-A");
  git("commit", "-m", "rules only on the head");
  const result = await report({ system: bin("system", "0.2.1") });
  expect(result.rulecheck).toBeUndefined();
  expect(order()).toEqual(["test"]);
});

function agentSession(
  repo: string,
  system: string,
  root: string,
  rulecheckMode: "shadow" | "enforce" = "enforce",
) {
  const events: AgentCloseoutEvent[] = [];
  const session = createCloseoutSession(repo, {
    policy: async () => workspacePolicyFiles(repo),
    probeChecks: true,
    rulecheckMode,
    basePath: [system, dirname(Bun.which("git")!), "/bin", join(root, "none")].join(delimiter),
    onProgress: (progress) =>
      events.push({
        runId: "run",
        itemId: "item",
        sequence: events.length,
        at: Date.now(),
        progress,
      }),
  });
  const listed = async () =>
    (JSON.parse(await session.report()).required as { id: string }[]).map(({ id }) => id);
  return { session, events, listed };
}

test("the agent runs Rulecheck with run_check and Closeout reuses its clean result", async () => {
  const { root, repo, git, bin, order, log } = setup("base-rule");
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const base = git("rev-parse", "origin/main");
  const head = git("rev-parse", "HEAD");
  const { session, events, listed } = agentSession(repo, bin("system", "0.2.1"), root);
  expect(await listed()).toContain("rulecheck");
  expect(await session.run("rulecheck")).toBe("rulecheck passed.");
  expect(order()).toHaveLength(1);
  expect(order()[0]).toStartWith("rulecheck base-rule check --root ");
  const passes = turnPasses(events);
  expect(passes).toMatchObject([{ id: "rulecheck", head, base }]);

  const pass = await trustedRulecheckPass(repo, passes, base, head);
  const reused = pass && reusableRulecheck(pass.stdout, "enforce");
  expect(reused).toEqual({
    outcome: "clean",
    findings: [],
    version: "0.2.1",
    stderrTail: "stderr from 0.2.1",
  });
  expect(await trustedRulecheckPass(repo, passes, base, base)).toBeUndefined();

  rmSync(log);
  const checks = createCloseoutSession(repo, {
    policy: async () => workspacePolicyFiles(repo),
    builtinRulecheck: true,
    carried: [RULECHECK_REUSED],
    basePath: [bin("other", "0.2.1"), dirname(Bun.which("git")!), "/bin"].join(delimiter),
  });
  const report = await checks.runRemaining("enforce");
  expect(JSON.parse(report).rulecheck).toBeUndefined();
  expect(order()).toEqual(["test"]);
  expect(JSON.parse(withRulecheck(report, reused!)).rulecheck).toEqual(reused);
});

test.each(["shadow", "enforce"] as const)(
  "an agent's Rulecheck findings in %s mode",
  async (mode) => {
    const { root, repo, git, bin, order, log } = setup("base-rule");
    writeFileSync(join(repo, "README.md"), "change\n");
    git("add", "-A");
    git("commit", "-m", "change");
    const base = git("rev-parse", "origin/main");
    const head = git("rev-parse", "HEAD");
    const system = bin("system", "0.2.1", 1, FINDINGS);
    const { session, events } = agentSession(repo, system, root, mode);
    const answer = await session.run("rulecheck");
    expect(answer).toContain("src/a.ts:3:1 R: Use waitFor.");
    expect(answer).toContain("src/b.ts:9:5 R: Use waitFor.");
    if (mode === "enforce") {
      // The check fails with the findings and records no pass Closeout could reuse.
      expect(answer).toStartWith("rulecheck failed (exit 1).");
      expect(answer).toContain("This repository enforces Rulecheck: fix them.");
      expect(turnPasses(events)).toEqual([]);
    } else {
      expect(answer).toStartWith("rulecheck passed.");
      expect(answer).toContain("This repository records them without failing.");
    }
    const pass = await trustedRulecheckPass(repo, turnPasses(events), base, head);
    const reused = pass ? reusableRulecheck(pass.stdout, mode) : undefined;
    rmSync(log);
    const checks = createCloseoutSession(repo, {
      policy: async () => workspacePolicyFiles(repo),
      builtinRulecheck: true,
      carried: reused ? [RULECHECK_REUSED] : [],
      basePath: [system, dirname(Bun.which("git")!), "/bin"].join(delimiter),
    });
    const ran = await checks.runRemaining(mode);
    const report = JSON.parse(reused ? withRulecheck(ran, reused) : ran);
    expect(report.rulecheck).toMatchObject({
      outcome: "findings",
      findings: JSON.parse(FINDINGS).findings,
    });
    if (mode === "shadow") {
      // Shadow reuses the agent's findings and runs the remaining checks.
      expect(order()).toEqual(["test"]);
    } else {
      // Enforce runs Rulecheck again and stops on its findings before any check.
      expect(reused).toBeUndefined();
      expect(order()).toHaveLength(1);
      expect(order()[0]).toStartWith("rulecheck base-rule check");
      expect(report.required).toMatchObject([{ id: "test", status: "missing" }]);
    }
  },
);

test("a changed .rulecheck tree on main rejects the agent's Rulecheck run", async () => {
  const { root, repo, git, bin } = setup("base-rule");
  git("checkout", "-b", "candidate");
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const base = git("rev-parse", "origin/main");
  const head = git("rev-parse", "HEAD");
  const { session, events } = agentSession(repo, bin("system", "0.2.1"), root);
  expect(await session.run("rulecheck")).toBe("rulecheck passed.");
  const [pass] = turnPasses(events);
  git("checkout", "main");
  writeFileSync(join(repo, ".rulecheck", "rules", "rule"), "new-rule");
  git("commit", "-am", "new rule on main");
  // A main with another rules tree never matches the recorded digest.
  const main = git("rev-parse", "HEAD");
  expect(await trustedRulecheckPass(repo, [{ ...pass!, base: main }], main, head)).toBeUndefined();
  expect(await trustedRulecheckPass(repo, [pass!], base, head)).toBeDefined();
});

test("a policy check named rulecheck is not shadowed by the built-in one", async () => {
  const { root, repo, git, bin, order, log } = setup("base-rule");
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    `specVersion: "0.1"
items:
  - { id: rulecheck, kind: command, gate: beforePR, exec: ["sh", "-c", "echo policy >> ${log}"], timeoutSeconds: 30 }
`,
  );
  git("add", "-A");
  git("commit", "-m", "policy check named rulecheck");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const { session, events, listed } = agentSession(repo, bin("system", "0.2.1"), root);
  expect(await listed()).toEqual(["rulecheck"]);
  expect(await session.run("rulecheck")).toBe("rulecheck passed.");
  expect(order()).toEqual(["policy"]);
  const passes = turnPasses(events);
  const forged = passes.map((pass) => ({ ...pass, command: "x" }));
  const base = git("rev-parse", "origin/main");
  const head = git("rev-parse", "HEAD");
  expect(await trustedRulecheckPass(repo, [...passes, ...forged], base, head)).toBeUndefined();
});

test("without the repository's mode the agent's session lists no rulecheck check", async () => {
  const { repo, git } = setup("base-rule");
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const session = createCloseoutSession(repo, {
    policy: async () => workspacePolicyFiles(repo),
    probeChecks: true,
  });
  const required = JSON.parse(await session.report()).required as { id: string }[];
  expect(required.map(({ id }) => id)).not.toContain("rulecheck");
});

test("without rules on main the agent's session lists no rulecheck check", async () => {
  const { root, repo, git, bin, order } = setup(undefined);
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const { session, listed } = agentSession(repo, bin("system", "0.2.1"), root);
  expect(await listed()).not.toContain("rulecheck");
  expect(await session.run("rulecheck")).toBe("No closeout check rulecheck. Call list_checks.");
  expect(order()).toEqual([]);
});

test("the Closeout session runs Rulecheck first and reports clean", async () => {
  const { bin, report, order, git, repo } = setup("base-rule");
  writeFileSync(join(repo, "README.md"), "change\n");
  git("add", "-A");
  git("commit", "-m", "change");
  const probe = spyOn(probes, "executeProbe");
  const result = await report({ system: bin("system", "0.2.1") }).finally(() =>
    probe.mockRestore(),
  );
  expect(probe).not.toHaveBeenCalled();
  expect(result.rulecheck).toEqual({
    outcome: "clean",
    findings: [],
    version: "0.2.1",
    stderrTail: "stderr from 0.2.1",
  });
  expect(order()[0]).toStartWith("rulecheck base-rule check --root ");
  expect(order()[0]).toEndWith(" --format json");
  expect(order()[1]).toBe("test");
});

test("exit 1 gives the parsed findings; the base's rules and baseline are used", async () => {
  const { bin, report, order, git, repo } = setup("base-rule");
  git("checkout", "-b", "candidate");
  git("checkout", "main");
  writeFileSync(join(repo, ".rulecheck", "baseline.json"), "{}");
  writeFileSync(join(repo, ".rulecheck", "rules", "rule"), "updated-main-rule");
  git("add", "-A");
  git("commit", "-m", "update rules and baseline on main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "candidate");
  writeFileSync(join(repo, ".rulecheck", "rules", "rule"), "head-rule");
  git("commit", "-am", "change the rule on the head");
  const result = await report({ system: bin("system", "0.2.1", 1, FINDINGS) });
  expect(result.rulecheck.outcome).toBe("findings");
  expect(result.rulecheck.findings).toEqual(JSON.parse(FINDINGS).findings);
  expect(order()[0]).toStartWith("rulecheck updated-main-rule check");
  expect(order()[0]).toEndWith("--baseline .rulecheck/baseline.json");
  expect(readFileSync(join(repo, ".rulecheck", "rules", "rule"), "utf8")).toBe("head-rule");
});

test("exit 2 is unjudged with the stderr tail", async () => {
  const { bin, report } = setup("base-rule");
  const system = bin("system", "0.2.1", 2);
  const path = join(system, "rulecheck");
  const script = readFileSync(path, "utf8");
  writeFileSync(
    path,
    script.replace(
      "exit 2",
      "head -c 300000 /dev/zero | tr '\\000' x >&2\necho final-diagnostic >&2\nexit 2",
    ),
  );
  const result = await report({ system });
  expect(result.rulecheck).toEqual({
    outcome: "unjudged",
    findings: [],
    version: "0.2.1",
    stderrTail: "x".repeat(2000 - "final-diagnostic".length) + "final-diagnostic",
    reason: "Rulecheck couldn't judge this head",
  });
});

test("the checkout's mise bin path comes before the system PATH", async () => {
  const { bin, report } = setup("base-rule");
  const system = bin("system", "0.1.0");
  expect((await report({ system })).rulecheck.version).toBe("0.1.0");
  const mise = bin("mise", "0.2.1");
  expect((await report({ system, mise: [mise] })).rulecheck.version).toBe("0.2.1");
});

test("no Rulecheck anywhere says it isn't installed", async () => {
  const { report } = setup("base-rule");
  const result = await report({});
  expect(result.rulecheck.outcome).toBe("unjudged");
  expect(result.rulecheck.reason).toBe("Rulecheck isn't installed; pin it in mise.toml");
  expect(result.rulecheck.version).toBeNull();
});

test("the final report includes Rulecheck even without a policy", async () => {
  const { bin, report, git } = setup("base-rule");
  git("rm", ".agents/closeout.yaml");
  git("commit", "-m", "remove policy");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const result = await report({ system: bin("system", "0.2.1") });
  expect(result.required).toEqual([]);
  expect(result.rulecheck.outcome).toBe("clean");
});

test('a runner work turn with closeoutChecks "full" keeps the Stop hook and tools', async () => {
  const { root, repo, git } = setup(undefined);
  const mainSha = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "change.txt"), "candidate");
  git("add", "change.txt");
  git("commit", "-m", "candidate");
  const baseSha = git("rev-parse", "HEAD");
  const repositoryBundle = join(root, "repo.bundle");
  git("bundle", "create", repositoryBundle, "--all");
  chmodSync(repositoryBundle, 0o600);
  const home = join(root, "home");
  const outputDirectory = join(root, "output");
  const workRoot = join(root, "work");
  for (const dir of [home, outputDirectory, workRoot]) mkdirSync(dir);
  signInRunnerAccount(home, "claude");
  const executionId = ulid();
  const scriptPath = join(root, "agent.json");
  const tracePath = join(root, "trace.json");
  const stop = {
    type: "closeout_stop",
    scriptPath: join(workRoot, ".paws", "runs", executionId, "closeout-stop.ts"),
  };
  writeFileSync(
    scriptPath,
    JSON.stringify({
      model: "fixture-model",
      steps: [
        { type: "get_closeout" },
        { type: "run_closeout", id: "test" },
        stop,
        stop,
        { type: "end" },
      ],
    }),
  );
  const issuedAt = Date.now();
  const job = RunnerJobSchema.parse({
    executionId,
    command: {
      type: "run",
      id: "cmd",
      runnerId: "runner",
      workspaceId: "workspace",
      runId: "run",
      itemId: "item",
      generation: 1,
      issuedAt,
      expiresAt: issuedAt + 60_000,
      profile: { agent: "claude", model: "fixture-model" },
      account: RUNNER_ACCOUNT,
      repository: {
        owner: "acme",
        repo: "repo",
        remoteUrl: "https://github.com/acme/repo.git",
        baseSha,
        mainSha,
      },
      checkpoint: false,
      closeoutChecks: "full",
      fromCi: ["test"],
      prompt: "Work on the issue.",
    },
  });
  const result = await executeRunnerCommand({
    job,
    repositoryBundle,
    outputDirectory,
    workRoot,
    home,
    resultsGid: process.getgid!(),
    launch: {
      command: process.execPath,
      args: [
        new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname,
        tracePath,
        scriptPath,
      ],
    },
  });
  expect(result.run).toMatchObject({ stopReason: "end_turn" });
  const delivered = JSON.parse(readFileSync(join(outputDirectory, "result.json"), "utf8"));
  expect(JSON.parse(delivered.run.closeoutReport)).toMatchObject({
    required: [{ id: "test", status: "from_ci" }],
  });
  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  expect(JSON.parse(trace.closeouts[0])).toMatchObject({
    required: [{ id: "test", status: "from_ci" }],
  });
  expect(trace.closeouts[1]).toContain("taken from CI");
  expect(trace.stopDecisions).toEqual([
    { decision: "block", reason: expect.stringContaining("call open_pull_request") },
    {},
  ]);
});

test.each([
  { mode: "enforce", exit: 1, output: FINDINGS, outcome: "findings", run: false },
  { mode: "enforce", exit: 2, output: "invalid json", outcome: "unjudged", run: false },
  { mode: "shadow", exit: 1, output: FINDINGS, outcome: "findings", run: true },
  { mode: "enforce", exit: 0, output: '{"findings":[]}', outcome: "clean", run: true },
] as const)("accountless checks in $mode mode with $outcome", async (scenario) => {
  const { root, repo, git, bin, order } = setup("base-rule");
  const log = join(root, "order.log");
  const item = (id: string, exec: string[], extra = "") => `
  - id: ${id}
    kind: command
    gate: beforePR
    exec: ${JSON.stringify(exec)}
    timeoutSeconds: 30
    ${extra}`;
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    'specVersion: "0.1"\nitems:' +
      item("lint", ["sh", "-c", `echo lint >> ${log}`]) +
      item("ci", ["sh", "-c", `echo ci >> ${log}`]) +
      item("failure", ["sh", "-c", `echo failure >> ${log}; exit 1`]) +
      item("test", ["bun", "test"], "select: { runner: bun }") +
      item("unmatched", ["false"], 'paths: ["docs/**"]') +
      "\n",
  );
  git("add", "-A");
  git("commit", "-m", "trusted policy");
  const mainSha = git("rev-parse", "HEAD");
  const policy = workspacePolicyFiles(repo);
  if (!policy.ok || policy.absent) throw new Error("Missing test policy");
  writeFileSync(join(repo, ".agents", "closeout.yaml"), 'specVersion: "0.1"\nitems: []\n');
  const fixture = 'import { test } from "bun:test"; test("fixture", () => {});\n';
  writeFileSync(join(repo, "earlier.test.ts"), fixture);
  git("add", ".");
  git("commit", "-m", "earlier change and candidate policy");
  const since = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "latest.test.ts"), fixture);
  git("add", ".");
  git("commit", "-m", "latest change");
  const baseSha = git("rev-parse", "HEAD");
  const repositoryBundle = join(root, "repo.bundle");
  git("bundle", "create", repositoryBundle, "--all");
  const home = join(root, "home");
  const outputDirectory = join(root, "output");
  const workRoot = join(root, "work");
  for (const dir of [home, outputDirectory, workRoot]) mkdirSync(dir);
  const runtime = join(root, "runtime");
  mkdirSync(runtime);
  const toolBin = bin("runtime/bin", "0.2.1", scenario.exit, scenario.output);
  writeFileSync(
    join(toolBin, "bun"),
    `#!/bin/sh\nfor arg do case "$arg" in *.test.ts) echo "$arg" >> ${log};; esac; done\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
  const mise = join(root, "mise");
  writeFileSync(mise, `#!/bin/sh\nif [ "$1" = where ]; then printf '%s' '${runtime}'; fi\n`, {
    mode: 0o755,
  });

  const issuedAt = Date.now();
  const result = await executeRunnerCommand({
    job: {
      executionId: ulid(),
      command: {
        type: "checks",
        id: "cmd",
        runnerId: "runner",
        workspaceId: "workspace",
        runId: "run",
        itemId: "item",
        generation: 1,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        repository: {
          owner: "acme",
          repo: "repo",
          remoteUrl: "https://github.com/acme/repo.git",
          baseSha,
          mainSha,
        },
        runtimes: [{ tool: "rulecheck", version: "0.2.1" }],
        closeoutRulesFirst: true,
        rulecheckMode: scenario.mode,
        fromCi: ["ci"],
        carried: ["lint"],
        closeoutFocus: {
          scope: "changed",
          head: since,
          policyDigest: policy.digest,
          passed: [],
          since: ["test"],
        },
      },
    },
    repositoryBundle,
    outputDirectory,
    workRoot,
    home,
    resultsGid: process.getgid!(),
    mise: { path: mise },
    async runAgent() {
      throw new Error("Checks started an agent");
    },
  });
  expect(result.run).toMatchObject({
    stopReason: "end_turn",
    cancelled: false,
    timedOut: false,
    authRequired: false,
    agentExited: true,
  });
  expect(result.run.sessionId).toBeUndefined();
  expect(readdirSync(home)).not.toContain(".paws-accounts");
  expect(existsSync(join(outputDirectory, "agent-state.txt"))).toBe(false);
  expect(JSON.parse(readFileSync(join(outputDirectory, "result.json"), "utf8"))).toEqual(result);
  expect(Buffer.byteLength(result.run.closeoutReport!)).toBeLessThanOrEqual(60_000);
  expect(JSON.parse(result.run.closeoutReport!)).toMatchObject({
    rulecheck: { outcome: scenario.outcome },
    required: [
      { id: "lint", status: "carried" },
      { id: "ci", status: "from_ci" },
      { id: "failure", status: scenario.run ? "failed" : "missing" },
      { id: "test", status: scenario.run ? "passed" : "missing" },
    ],
  });
  expect(order()[0]).toStartWith("rulecheck base-rule ");
  expect(order().slice(1)).toEqual(scenario.run ? ["failure", "./latest.test.ts"] : []);
  const events = readFileSync(join(outputDirectory, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.every((event) => event.type === "closeout")).toBe(true);
  expect(
    events
      .filter((event) => event.type === "closeout" && event.progress.type === "started")
      .map((event) => event.progress.id),
  ).toEqual(scenario.run ? ["failure", "test"] : []);
});
