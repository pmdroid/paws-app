import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  createWorkerSupervisor,
  createRunnerResultDirectory,
  markRunnerAccountSignedIn,
  openRunnerAccountHome,
  publishRunnerJob,
  resetUnknownAgentUnits,
  RUNNER_SKILLS_ENV,
  type RunnerJob,
  type RunnerSystemctl,
} from "../src/runner-execution";

const roots: string[] = [];
const pids: number[] = [];
const id = "01K00000000000000000000000";
const unit = `paws-agent@${id}.service`;
const skillsPath = "/var/lib/paws-runner/skills/sets/01K00000000000000000000001";

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2)[0]!);
  } catch {
    return false;
  }
}

function fakeSystemctl(fail?: string, exitsAtOnce = false, showFails = false) {
  const result = { output: "Result=oom-kill\n" };
  const calls: string[][] = [];
  let pid: number | undefined;
  const systemctl: RunnerSystemctl = async (args) => {
    calls.push([...args]);
    if (args[0] === "start") {
      if (fail) return { code: 1, output: fail };
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      pid = child.pid!;
      pids.push(pid);
      return { code: 0, output: "" };
    }
    if (args.includes("--property=Result")) return { code: 0, output: result.output };
    if (args.includes("--property=ExecMainCode"))
      return { code: 0, output: "ExecMainCode=1\nExecMainStatus=1\n" };
    if (args[0] === "show")
      return showFails
        ? { code: 1, output: "Failed to connect to bus" }
        : { code: 0, output: `${exitsAtOnce ? 0 : (pid ?? 0)}\n` };
    if (args[0] === "reset-failed") return { code: 0, output: "" };
    if (args[0] === "stop") {
      const main = pid;
      if (main !== undefined && running(main)) {
        process.kill(main, "SIGKILL");
        for (let wait = 0; wait < 500 && running(main); wait++)
          await new Promise((r) => setTimeout(r, 10));
      }
      return { code: 0, output: "" };
    }
    return { code: 1, output: "unexpected" };
  };
  return { calls, systemctl, result };
}

function prepared(
  root: string,
  account?: Extract<RunnerJob["command"], { type: "probe" }>["account"],
  type: "probe" | "login_check" | "checks" = "probe",
) {
  const spoolRoot = join(root, "spool");
  mkdirSync(spoolRoot, { mode: 0o700 });
  chmodSync(spoolRoot, 0o700);
  const resultsRoot = join(root, "results");
  mkdirSync(resultsRoot, { mode: 0o700 });
  chmodSync(resultsRoot, 0o700);
  const spool = { root: spoolRoot, runnerUid: process.getuid!() };
  const repositoryBundle = join(root, "fixture.bundle");
  if (type === "checks") writeFileSync(repositoryBundle, "fixture", { mode: 0o600 });
  const job: RunnerJob = {
    executionId: id,
    ...(account ? { managedSignIn: true } : {}),
    command: {
      id: "cmd",
      runnerId: "runner",
      workspaceId: "ws",
      issuedAt: 1,
      expiresAt: 2,
      ...(type === "probe"
        ? { type, profile: { agent: "codex" as const, model: null } }
        : type === "login_check"
          ? { type, agent: "codex" as const }
          : {
              type,
              itemId: "item",
              runId: "run",
              generation: 1,
              repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
              closeoutRulesFirst: true,
              rulecheckMode: "shadow",
            }),
      ...(account ? { account } : {}),
    },
  };
  publishRunnerJob(spool, job, type === "checks" ? { repositoryBundle } : {});
  return {
    spool,
    results: { root: resultsRoot, runnerUid: process.getuid!() },
  };
}

function setup(
  fail?: string,
  shared?: {
    root: string;
    exitsAtOnce?: boolean;
    showFails?: boolean;
    jobs?: ReturnType<typeof prepared>;
    agentHome?: string;
  },
) {
  const root = shared?.root ?? mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  if (!shared) roots.push(root);
  const fake = fakeSystemctl(fail, shared?.exitsAtOnce, shared?.showFails);
  const supervisor = createWorkerSupervisor({
    stateRoot: join(root, "workers"),
    agentEnvRoot: root,
    ...(shared?.jobs ?? {}),
    ...(shared?.agentHome ? { agentHome: shared.agentHome } : {}),
    systemctl: fake.systemctl,
    skills: { prepareHome() {}, hold: () => skillsPath, release() {} },
  });
  return { root, fake, supervisor, envFile: join(root, `${id}.env`) };
}

test("a turn starts its unit with an environment file and stops it through systemctl", async () => {
  const { root, fake, supervisor, envFile } = setup();
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
  expect(fake.calls).toEqual([
    ["start", unit],
    ["show", "--property=MainPID", "--value", unit],
  ]);
  expect(statSync(envFile).mode & 0o7777).toBe(0o600);
  const lines = readFileSync(envFile, "utf8").trimEnd().split("\n");
  expect(lines[0]).toBe("PAWS_RESUME=");
  expect(lines[1]).toBe(`${RUNNER_SKILLS_ENV}=${skillsPath}`);
  expect(lines[2]).toMatch(new RegExp(`^PAWS_[A-Z_]+=[0-9a-f]{16}/${id}$`));
  expect(lines.slice(3)).toEqual(
    existsSync("/run/paws-agent-docker")
      ? ["DOCKER_HOST=unix:///run/paws-agent-docker/docker.sock"]
      : [],
  );
  expect(supervisor.alive!(id)).toBe(true);
  writeFileSync(join(root, `${id}.log`), "worker says hello\n", { flag: "a" });
  expect(supervisor.log!(id)).toContain("worker says hello");

  await supervisor.stop(id);
  expect(fake.calls.at(-1)).toEqual(["stop", unit]);
  expect(supervisor.alive!(id)).toBe(false);
  expect(existsSync(envFile)).toBe(false);

  await supervisor.resume!(id);
  expect(readFileSync(envFile, "utf8")).toStartWith("PAWS_RESUME=--resume\n");
  await supervisor.stop(id);
  expect(existsSync(envFile)).toBe(false);
  expect(existsSync(join(root, `${id}.log`))).toBe(true);
  supervisor.discard!(id);
  expect(existsSync(join(root, `${id}.log`))).toBe(false);
  supervisor.discard!(id);
});

test("standalone Closeout checks use the execution unit", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-checks-user-"));
  roots.push(root);
  const agentHome = join(root, "agent");
  mkdirSync(agentHome, { mode: 0o700 });
  const { fake, supervisor } = setup(undefined, {
    root,
    agentHome,
    jobs: prepared(root, undefined, "checks"),
  });
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
  expect(fake.calls[0]).toEqual(["start", unit]);
  const unitSpec = readFileSync(
    new URL("../deploy/linux/paws-agent@.service", import.meta.url),
    "utf8",
  );
  expect(unitSpec).toMatch(/^User=paws-runner$/m);
  expect(unitSpec.split("[Service]")[1]?.split("[")[0]).toMatch(/^OOMPolicy=continue$/m);
  await supervisor.stop(id);
});

test("a failing systemctl start fails the run and names the unit", async () => {
  const { fake, supervisor, envFile } = setup(
    `Failed to start ${unit}: Access denied\nSee system logs.`,
  );
  const failure = await supervisor.start(id).then(
    () => null,
    (error: Error) => error.message,
  );
  expect(failure).toContain(`could not start ${unit}: Failed to start ${unit}: Access denied`);
  expect(fake.calls).toEqual([["start", unit]]);
  expect(existsSync(envFile)).toBe(false);
  expect(supervisor.alive!(id)).toBe(false);
  await supervisor.stop(id);
  expect(fake.calls).toEqual([["start", unit]]);
});

test("a worker that already exited when systemd is asked keeps its admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  roots.push(root);
  const { fake, supervisor } = setup(undefined, {
    root,
    exitsAtOnce: true,
  });
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
  expect(fake.calls.map((call) => call[0])).toEqual(["start", "show"]);
  expect(supervisor.alive!(id)).toBe(false);
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: true });
});

test("a failed MainPID query after the worker persisted its result keeps the admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  roots.push(root);
  const jobs = prepared(root);
  const directory = createRunnerResultDirectory(jobs.results, id);
  writeFileSync(join(directory, "result.json"), "{}", { mode: 0o600 });
  chmodSync(join(directory, "result.json"), 0o600);
  const { fake, supervisor } = setup(undefined, { root, showFails: true, jobs });
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
  expect(fake.calls.map((call) => call[0])).toEqual(["start", "show"]);
  expect(supervisor.alive!(id)).toBe(false);
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: true });
});

test("a failed MainPID query with no result stops the unit and fails the launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  roots.push(root);
  const jobs = prepared(root);
  const { fake, supervisor } = setup(undefined, { root, showFails: true, jobs });
  await expect(supervisor.start(id)).rejects.toThrow("Runner worker did not start");
  expect(fake.calls.map((call) => call[0])).toEqual(["start", "show", "stop"]);
});

test("an account-bound run leaves the agent home's folders as they are and keeps the binding private", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  roots.push(root);
  const account = {
    accountId: "01JACCOUNTA000000000000000",
    bindingId: "01JBINDINGA000000000000000",
  };
  const jobs = prepared(root, account);
  const agentHome = join(root, "agent");
  mkdirSync(agentHome, { mode: 0o700 });
  for (const folder of [".cache/mise", ".local/share/mise"])
    mkdirSync(join(agentHome, folder), { recursive: true, mode: 0o700 });
  for (const folder of [".cache", ".cache/mise", ".local", ".local/share", ".local/share/mise"])
    chmodSync(join(agentHome, folder), 0o700);
  const bindingHome = openRunnerAccountHome(agentHome, account, "codex", { signIn: true });
  markRunnerAccountSignedIn(bindingHome, account, "codex");
  const { fake, supervisor } = setup(undefined, { root, jobs, agentHome });
  expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
  expect(fake.calls.map((call) => call[0])).toEqual(["start", "show"]);
  const mode = (path: string) => statSync(path).mode & 0o777;
  expect([
    mode(join(agentHome, ".cache")),
    mode(join(agentHome, ".local/share")),
    mode(join(agentHome, ".cache/mise")),
    mode(join(agentHome, ".local/share/mise")),
  ]).toEqual([0o700, 0o700, 0o700, 0o700]);
  expect(mode(join(bindingHome, "account.json"))).toBe(0o600);
  await supervisor.stop(id);
});

for (const type of ["login_check", "probe"] as const)
  test(`a ${type} for an account starts its unit and leaves the agent folders to it`, async () => {
    const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
    roots.push(root);
    const account = {
      accountId: "01JACCOUNTA000000000000000",
      bindingId: "01JBINDINGA000000000000000",
    };
    const agentHome = join(root, "agent");
    mkdirSync(agentHome, { mode: 0o700 });
    const signedIn = openRunnerAccountHome(agentHome, account, "codex", {
      signIn: true,
      folders: false,
    });
    markRunnerAccountSignedIn(signedIn, account, "codex");
    const jobs = prepared(root, account, type);
    const { fake, supervisor } = setup(undefined, {
      root,
      jobs,
      agentHome,
    });
    expect(await supervisor.start(id)).toEqual({ alreadyAdmitted: false });
    expect(fake.calls[0]).toEqual(["start", unit]);
    const home = join(agentHome, ".paws-accounts", account.bindingId);
    expect(readdirSync(home).filter((name) => !name.startsWith("."))).toEqual(["account.json"]);
    for (const folder of [".codex", ".claude", ".config", ".local", ".cache"])
      expect(existsSync(join(home, folder))).toBe(false);
    await supervisor.stop(id);
  });

test("systemd worker exit status is available without a child exit listener", async () => {
  const f = setup();
  try {
    await f.supervisor.start(id);
    expect(await f.supervisor.exitStatus!(id)).toBe("code 1");
    expect(await f.supervisor.unitResult!(id)).toBe("oom-kill");
  } finally {
    await f.supervisor.stop(id);
  }
});

test("a main SIGKILL under continue is distinguished from an explicit stop", async () => {
  const { supervisor, fake } = setup();
  await supervisor.start(id);
  try {
    fake.result.output = "Result=signal\nExecMainCode=2\nExecMainStatus=15\n";
    expect(await supervisor.unitResult!(id)).toBe("signal");
    fake.result.output = "Result=signal\nExecMainCode=2\nExecMainStatus=9\n";
    expect(await supervisor.unitResult!(id)).toBe("oom-kill");
  } finally {
    await supervisor.stop(id);
  }
  expect(await supervisor.unitResult!(id)).toBe("signal");
});

test("resets a finished agent unit and leaves its running worker alone", async () => {
  const { fake, supervisor } = setup();
  await supervisor.start(id);
  await supervisor.resetUnit!(id);
  expect(fake.calls.some(([verb]) => verb === "reset-failed")).toBe(false);
  await supervisor.stop(id);
  await supervisor.resetUnit!(id);
  expect(fake.calls.slice(-2)).toEqual([
    ["stop", unit],
    ["reset-failed", unit],
  ]);
});

test("startup resets only failed agent units with no job in the spool", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-agent-unit-"));
  roots.push(root);
  const { spool } = prepared(root);
  const unknown = "paws-agent@01K00000000000000000000001.service";
  const runningUnit = "paws-agent@01K00000000000000000000002.service";
  const calls: string[][] = [];
  await resetUnknownAgentUnits(spool, async (args) => {
    calls.push([...args]);
    return {
      code: 0,
      output:
        args[0] === "list-units"
          ? [
              `${unit} loaded failed failed`,
              `${unknown} loaded failed failed`,
              `${runningUnit} loaded active running`,
              "paws-agent@invalid.service loaded failed failed",
              "paws-runner.service loaded failed failed",
            ].join("\n")
          : "",
    };
  });
  expect(calls.map(([verb]) => verb)).toEqual(["list-units", "reset-failed"]);
  expect(calls[0]).toContain("--state=failed");
  expect(calls[1]).toEqual(["reset-failed", unknown]);
});
