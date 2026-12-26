import { setJournalSink } from "../journal";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  lstatSync,
  linkSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  checkoutPolicyFiles,
  createCloseoutSession,
  workspacePolicyFiles,
  type CloseoutSession,
} from "../closeout-spec";
import { waitFor } from "../../test/wait-for";
import {
  CHECK_STARTED_NOTIFY,
  type CloseoutCarry,
  finishAnswer,
  getCloseoutReport,
  startAskTeamBridge,
} from "./ask-team";
import {
  CLOSEOUT_FINISH_UNAVAILABLE,
  CLOSEOUT_STOP_TIMEOUT_SECONDS,
  closeoutFinishLine,
  closeoutStopCommand,
  closeoutStopScript,
  codexConfigWithTrustedHooks,
  codexStopHookTrustHash,
  installCloseoutStopHook,
  installCodexRunHome,
} from "./closeout-hook";

const roots: string[] = [];

type Listing = {
  required?: { id: string; status: string; failed_attempts: number }[];
  decision?: string;
};
type Call = (tool: string, args?: Record<string, unknown>) => Promise<Listing>;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("finish is allowed when nothing is pending and only exhausted checks block it", () => {
  expect(closeoutFinishLine(JSON.stringify({ pending: [], blocked: null }))).toBe("{}");
  expect(closeoutFinishLine('{"pending":["test"],"blocked":null}')).toBe(
    JSON.stringify({
      decision: "block",
      reason:
        "Cannot finish yet. Check test is not finished. Call list_checks before using run_check.",
    }),
  );
  expect(closeoutFinishLine('{"pending":["prepare","engine"],"blocked":null}')).toContain(
    "Checks prepare, engine are not finished.",
  );
  expect(
    closeoutFinishLine(
      JSON.stringify({
        required: [{ id: "prepare", status: "exhausted" }],
        pending: [],
        blocked:
          "Cannot finish yet. Check prepare is exhausted. Failed attempts 1 of 1. Hint: Run true.",
      }),
    ),
  ).toBe("{}");
  expect(
    closeoutFinishLine(
      JSON.stringify({
        required: [
          { id: "engine-test", status: "exhausted" },
          { id: "lint", status: "deferred" },
        ],
        pending: [],
        blocked: "Cannot finish yet. Check engine-test is exhausted.",
      }),
    ),
  ).toBe("{}");
  expect(
    closeoutFinishLine(
      JSON.stringify({ required: [], pending: [], blocked: "The Closeout policy is invalid." }),
    ),
  ).toContain("The Closeout policy is invalid.");
  expect(
    closeoutFinishLine('{"pending":["engine"],"blocked":"changed paths are unavailable"}'),
  ).toBe(
    JSON.stringify({
      decision: "block",
      reason:
        "Cannot finish yet. changed paths are unavailable. Pending checks: engine. Call list_checks before using run_check.",
    }),
  );
  expect(closeoutFinishLine("")).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
  expect(closeoutFinishLine("[]")).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
  expect(closeoutFinishLine('{"pending":[1],"blocked":null}')).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
  expect(closeoutFinishLine('{"blocked":null}')).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
});

test("codex stop trust hash matches the 0.159.3 command fingerprint", () => {
  expect(codexStopHookTrustHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 30)).toBe(
    "sha256:27857bd86af697f8f80138f6067bb060ed077bd92458046d9981925feb488f1f",
  );
  expect(codexStopHookTrustHash("/tmp/tmp.jNUmUbOf7c/stop-hook", 31)).not.toBe(
    "sha256:27857bd86af697f8f80138f6067bb060ed077bd92458046d9981925feb488f1f",
  );
});

test("codex overlay config forces hooks on and records only the stop hook trust", () => {
  const key = "/tmp/run/codex-home/hooks.json:stop:0:0";
  const hash = "sha256:abc";
  const config = (source: string) => codexConfigWithTrustedHooks(source, [{ key, hash }]);
  const patched = config('model = "gpt"\n[features]\nhooks = false\n\n[sandbox]\nhooks = false\n');
  expect(patched).toContain('model = "gpt"');
  expect(patched).toContain("hooks = true");
  expect(patched).toContain("[sandbox]\nhooks = false");
  expect(patched).toContain(`[hooks.state."${key}"]`);
  expect(patched).toContain(`trusted_hash = "${hash}"`);
  expect(patched).toContain("enabled = true");
  expect(config("features.hooks = false\n")).toContain("features.hooks = true");
  expect(config('features = { sandbox = "workspace-write" }\n')).toContain(
    'features = { sandbox = "workspace-write", hooks = true }',
  );
  expect(config("features = { hooks = false }\n")).toContain("features = { hooks = true }");
  expect(config("")).toContain("[features]\nhooks = true");
});

test("OpenCode skips file-based stop hook installation", async () => {
  const root = temp();
  expect(
    await installCloseoutStopHook({
      agent: "opencode",
      runDirectory: join(root, "run"),
      socketPath: join(root, "run", "ask-team.sock"),
      sourceEnv: {},
    }),
  ).toBeUndefined();
});

test("the stop hook allows an empty policy and refuses a pending check", async () => {
  const root = temp();
  const empty = await hookAgainst(root, "empty");
  expect(empty.status).toBe(0);
  expect(empty.stdout.trim()).toBe("{}");
  expect(empty.tools).not.toContain("closeout_finish");

  const pendingRoot = temp();
  const repo = join(pendingRoot, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  writeFileSync(join(repo, "src.txt"), "change\n");
  const pending = await hookAgainst(pendingRoot, "pending", repo);
  expect(pending.status).toBe(0);
  expect(JSON.parse(pending.stdout)).toEqual({
    decision: "block",
    reason:
      "Cannot finish yet. Check test is not finished. Call list_checks before using run_check.",
  });
});

test("closeout_finish honours repository limits for pending and unavailable reports", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  writeFileSync(join(repo, "src.txt"), "change\n");
  const socketPath = join(root, "ask-team.sock");
  let unavailable = true;
  const bridge = await startAskTeamBridge({
    socketPath,
    closeoutStopLimits: { refusals: 1, unavailable: 5 },
    context: { itemId: "ENG-1", runId: "stop-limits", role: "implementer", worktreePath: repo },
    closeoutPolicy: async () =>
      unavailable
        ? { ok: false, unavailable: true, message: "Policy read failed" }
        : workspacePolicyFiles(repo),
    pullRequest: { async update() {} },
    signal: new AbortController().signal,
  });
  const finish = async () => JSON.parse(await callTool(socketPath, "closeout_finish", {})).answer;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await finish()).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
      const listed = JSON.parse(await callTool(socketPath, "list_checks", {}));
      expect(JSON.parse(listed.answer)).toMatchObject({ unavailable: true });
    }
    expect(await finish()).toBe("{}");
    unavailable = false;
    expect(await finish()).toBe(closeoutFinishLine('{"pending":["test"],"blocked":null}'));
    expect(await finish()).toBe("{}");
  } finally {
    await bridge.close();
  }
});

test("finish answers from recorded results while a new report would take a minute", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  const runDirectory = join(root, "run");
  const socketPath = join(runDirectory, "ask-team.sock");
  const timers: ReturnType<typeof setTimeout>[] = [];
  let slow = false;
  const controller = new AbortController();
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "slow", role: "implementer", worktreePath: repo },
    closeoutPolicy: async () => {
      if (slow) await new Promise((resolve) => timers.push(setTimeout(resolve, 60_000)));
      return workspacePolicyFiles(repo);
    },
    commandGuard: {
      hostAccess: true,
      worktree: repo,
      home: join(root, "home"),
      pawsRoot: join(root, "paws"),
    },
    signal: controller.signal,
  });
  const notFinished = {
    decision: "block",
    reason:
      "Cannot finish yet. Check test is not finished. Call list_checks before using run_check.",
  };
  try {
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    expect(
      JSON.parse(JSON.parse(await callTool(socketPath, "list_checks", {})).answer),
    ).toMatchObject({
      required: [],
    });
    writeFileSync(join(repo, "src.txt"), "change\n");
    const installed = await installCloseoutStopHook({
      agent: "claude",
      runDirectory,
      socketPath,
      sourceEnv: {},
    });
    const finish = async () => {
      slow = true;
      const started = Date.now();
      const ran = await runScript(installed?.scriptPath ?? "");
      expect(Date.now() - started).toBeLessThan(10_000);
      slow = false;
      return JSON.parse(ran.stdout) as unknown;
    };
    const slowPath = async () =>
      JSON.parse(closeoutFinishLine((await bridge.closeoutReport()) ?? "")) as unknown;

    expect(await finish()).toEqual(notFinished);
    expect(await slowPath()).toEqual(notFinished);

    expect(JSON.parse(await callTool(socketPath, "run_check", { id: "test" })).error).toBe(
      undefined,
    );
    expect(await finish()).toEqual({});
    expect(await slowPath()).toEqual({});

    spawnSync("git", ["add", "src.txt"], { cwd: repo });
    spawnSync("git", ["commit", "-m", "change"], { cwd: repo });
    expect(await finish()).toEqual(notFinished);
    expect(await slowPath()).toEqual(notFinished);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await bridge.close();
  }
});

test("list_checks preserves completed probes at the 60-second deadline", async () => {
  const root = temp();
  initRepo(root);
  mkdirSync(join(root, ".agents/probes"));
  writeFileSync(join(root, ".agents/probes/fast.ts"), "process.exit(0);");
  writeFileSync(join(root, ".agents/probes/slow.ts"), "setInterval(() => {}, 1000);");
  const rules = ["fast", "slow"].map(
    (id) => `  - { id: ${id}, summary: Test rule, probe: .agents/probes/${id}.ts, failOn: P1 }`,
  );
  writeFileSync(join(root, ".agents/paws.yaml"), `version: 1\nprobes:\n${rules.join("\n")}\n`);
  writeFileSync(join(root, ".agents/closeout.yaml"), 'specVersion: "0.1"');
  writeFileSync(join(root, "README.md"), "changed\n");
  const session = createCloseoutSession(root, { policy: async () => workspacePolicyFiles(root) });
  const signal = new AbortController().signal;
  expect(await getCloseoutReport({ closeout: session, signal, allowCloseoutRun: false })).toBe(
    await session.report(),
  );
  const advice = "Commit your work and end the turn";
  expect(JSON.parse(await getCloseoutReport({ signal })).message).toContain(advice);
  expect(JSON.parse(CLOSEOUT_FINISH_UNAVAILABLE).reason).toContain(advice);
  const deadline = new AbortController();
  const clock = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const realTimeout = globalThis.setTimeout;
  let probes = 0;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign((...[callback, ms, ...args]: Parameters<typeof setTimeout>) => {
      if (ms === 120_000 && ++probes === 2) setImmediate(() => deadline.abort());
      return realTimeout(callback, ms, ...args);
    }, realTimeout),
  );
  try {
    const answer = JSON.parse(await getCloseoutReport({ closeout: session, signal }));
    expect(clock).toHaveBeenCalledWith(60_000);
    expect(answer).toMatchObject({
      partial: true,
      rules: [
        { id: "fast", result: { exitCode: 0 } },
        { id: "slow", status: "Not evaluated" },
      ],
    });
    expect(answer.rules[1].result).toBeUndefined();
  } finally {
    timer.mockRestore();
    clock.mockRestore();
    await session.report();
  }
});

test("finish with nothing recorded and a slow policy is refused as unavailable in time", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  writeFileSync(join(repo, "src.txt"), "change\n");
  const runDirectory = join(root, "run");
  const socketPath = join(runDirectory, "ask-team.sock");
  const timers: ReturnType<typeof setTimeout>[] = [];
  const controller = new AbortController();
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "unlisted", role: "implementer", worktreePath: repo },
    closeoutPolicy: async () => {
      await new Promise((resolve) => timers.push(setTimeout(resolve, 60_000)));
      return workspacePolicyFiles(repo);
    },
    commandGuard: {
      hostAccess: true,
      worktree: repo,
      home: join(root, "home"),
      pawsRoot: join(root, "paws"),
    },
    signal: controller.signal,
  });
  try {
    const started = Date.now();
    const ran = JSON.parse(await callTool(socketPath, "closeout_finish", {})) as { answer: string };
    expect(ran.answer).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
    expect(Date.now() - started).toBeLessThan(11_000);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await bridge.close();
  }
}, 20_000);

test("finish resets unavailable refusals on a report or new head and pending refusals on a changed set", async () => {
  const repo = join(temp(), "repo");
  initRepo(repo);
  const pending = new Promise<never>(() => {});
  let recorded: string | undefined;
  const closeout: CloseoutSession = {
    recorded: () => (recorded === undefined ? pending : Promise.resolve(recorded)),
    report: () => pending,
    lastRecorded: () => pending,
    run: () => pending,
    settled: () => Promise.resolve(),
    runRemaining: () => pending,
  };
  const state = {};
  const signal = new AbortController().signal;
  const finish = () =>
    finishAnswer(closeout, { itemId: "ENG-1", worktreePath: repo }, signal, state);
  const unavailable = CLOSEOUT_FINISH_UNAVAILABLE;
  const realTimeout = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(
      (...[callback, ms, ...args]: Parameters<typeof setTimeout>) =>
        realTimeout(callback, ms === 8_000 || ms === 2_000 ? 0 : ms, ...args),
      realTimeout,
    ),
  );
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    expect(await finish()).toBe(unavailable);
    expect(await finish()).toBe(unavailable);
    recorded = '{"pending":[],"blocked":"Lint failed."}';
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await finish()).toBe(closeoutFinishLine(recorded));
    }
    recorded = undefined;
    expect(await finish()).toBe(unavailable);
    expect(await finish()).toBe(unavailable);
    expect(
      spawnSync("git", ["commit", "--allow-empty", "-m", "new head"], { cwd: repo }).status,
    ).toBe(0);
    expect(await finish()).toBe(unavailable);
    expect(await finish()).toBe(unavailable);
    expect(await finish()).toBe("{}");
    recorded = '{"pending":["lint"],"blocked":null}';
    for (let attempt = 0; attempt < 3; attempt++)
      expect(await finish()).toBe(closeoutFinishLine(recorded));
    expect(await finish()).toBe("{}");
    recorded = '{"pending":["test"],"blocked":null}';
    expect(await finish()).toBe(closeoutFinishLine(recorded));
    expect(lines.filter((line) => line.includes("letting the turn end"))).toEqual([
      expect.stringMatching(/item ENG-1 closeout_finish unavailable 3 times at [a-f0-9]+:/),
    ]);
  } finally {
    restore();
    timer.mockRestore();
  }
});

test("the last recorded report answers only for the head it was recorded at", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  writeFileSync(join(repo, "src.txt"), "change\n");
  const session = createCloseoutSession(repo, { policy: async () => workspacePolicyFiles(repo) });
  const report = await session.report();
  expect(await session.lastRecorded()).toBe(report);
  spawnSync("git", ["add", "src.txt"], { cwd: repo });
  spawnSync("git", ["commit", "-m", "change"], { cwd: repo });
  expect(await session.lastRecorded()).toBeUndefined();
  expect(await session.recorded()).toBeDefined();
  expect(await session.lastRecorded()).toBeDefined();
});

test("the stop hook waits 25 seconds for Paws, inside the hook's own limit", async () => {
  const root = temp();
  const installed = await installCloseoutStopHook({
    agent: "claude",
    runDirectory: join(root, "run"),
    socketPath: join(root, "run", "ask-team.sock"),
    sourceEnv: {},
  });
  const script = readFileSync(installed?.scriptPath ?? "", "utf8");
  expect(script).toContain("const WAIT_MS = 25000;");
  expect(CLOSEOUT_STOP_TIMEOUT_SECONDS).toBe(30);
});

test("a dead closeout socket still refuses finish", async () => {
  const root = temp();
  const installed = await installCloseoutStopHook({
    agent: "claude",
    runDirectory: join(root, "run"),
    socketPath: join(root, "run", "missing.sock"),
    sourceEnv: {},
  });
  const ran = spawnSync(installed?.scriptPath ?? "", { encoding: "utf8" });
  expect(ran.status).toBe(0);
  expect(ran.stdout.trim()).toBe(CLOSEOUT_FINISH_UNAVAILABLE);
});

test("codex home overlay keeps login links and does not edit the source home", async () => {
  const root = temp();
  const source = join(root, "source-codex");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "auth.json"), '{"token":"keep"}\n');
  writeFileSync(
    join(source, "config.toml"),
    '[features]\nhooks = false\nmodel_provider = "openai"\n',
  );
  const runDirectory = join(root, "run");
  const installed = await installCloseoutStopHook({
    agent: "codex",
    runDirectory,
    socketPath: join(runDirectory, "ask-team.sock"),
    sourceEnv: { CODEX_HOME: source },
  });
  const overlay = installed?.env.CODEX_HOME ?? "";
  expect(overlay).toBe(join(runDirectory, "codex-home"));
  expect(lstatSync(join(overlay, "auth.json")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(overlay, "auth.json"))).toBe(join(source, "auth.json"));
  expect(readFileSync(join(source, "config.toml"), "utf8")).toContain("hooks = false");
  const config = readFileSync(join(overlay, "config.toml"), "utf8");
  expect(config).toContain("hooks = true");
  expect(config).toContain('model_provider = "openai"');
  const command = closeoutStopCommand(process.execPath, installed?.scriptPath ?? "");
  expect(command).toBe(`'${process.execPath}' '${join(runDirectory, "closeout-stop.ts")}'`);
  const hash = codexStopHookTrustHash(command, CLOSEOUT_STOP_TIMEOUT_SECONDS);
  expect(config).toContain(`trusted_hash = "${hash}"`);
  expect(config).toContain(`[hooks.state."${join(overlay, "hooks.json")}:stop:0:0"]`);
  const hooks = JSON.parse(readFileSync(join(overlay, "hooks.json"), "utf8")) as {
    hooks: { Stop: Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }> };
  };
  expect(hooks.hooks.Stop[0]?.hooks[0]).toEqual({
    type: "command",
    command,
    timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS,
  });
  expect(readFileSync(join(source, "auth.json"), "utf8")).toBe('{"token":"keep"}\n');
});

test("the Claude stop hook runs the script with this process's Bun", async () => {
  const root = temp();
  const installed = await installCloseoutStopHook({
    agent: "claude",
    runDirectory: join(root, "run"),
    socketPath: join(root, "run", "ask-team.sock"),
    sourceEnv: {},
  });
  const meta = installed?.sessionMeta as {
    claudeCode: { options: { settings: { hooks: { Stop: { hooks: unknown[] }[] } } } };
  };
  expect(meta.claudeCode.options.settings.hooks.Stop[0]?.hooks[0]).toEqual({
    type: "command",
    command: process.execPath,
    args: [join(root, "run", "closeout-stop.ts")],
    timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS,
  });
});

test("installing the stop hook needs no python3 on PATH", async () => {
  const root = temp();
  const which = spyOn(Bun, "which").mockReturnValue(null);
  try {
    for (const agent of ["claude", "codex"] as const)
      expect(
        await installCloseoutStopHook({
          agent,
          runDirectory: join(root, agent),
          socketPath: join(root, agent, "ask-team.sock"),
          sourceEnv: { HOME: join(root, "home") },
        }),
      ).toBeDefined();
    expect(which).not.toHaveBeenCalledWith("python3");
  } finally {
    which.mockRestore();
  }
});

test("the stop hook file imports only Bun and Node built-ins", async () => {
  const root = temp();
  const installed = await installCloseoutStopHook({
    agent: "claude",
    runDirectory: join(root, "run"),
    socketPath: join(root, "run", "ask-team.sock"),
    sourceEnv: {},
  });
  const source = readFileSync(installed?.scriptPath ?? "", "utf8");
  expect(source.startsWith(`#!${process.execPath}\n`)).toBe(true);
  const imports = [...source.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/g)];
  expect(imports.length).toBeGreaterThan(0);
  for (const match of imports) expect(match[1] ?? match[2]).toMatch(/^(node:|bun(:|$))/);
  expect(source).not.toContain("require(");
});

test("the stop hook prints the answer it gets on the socket", async () => {
  expect(await hookWithAnswer(JSON.stringify({ id: 1, answer: "{}" }))).toEqual({
    status: 0,
    stdout: "{}\n",
  });
  const blocked = JSON.stringify({ decision: "block", reason: "Check test is not finished." });
  expect(await hookWithAnswer(JSON.stringify({ id: 1, answer: blocked }))).toEqual({
    status: 0,
    stdout: `${blocked}\n`,
  });
});

test("a malformed answer prints the unavailable block", async () => {
  for (const answer of [
    "not json",
    JSON.stringify({ id: 1 }),
    JSON.stringify({ id: 1, answer: "[]" }),
    JSON.stringify({ id: 1, answer: '{"decision":"allow"}' }),
    JSON.stringify({ id: 1, answer: '{"decision":"block","reason":"x","continue":false}' }),
  ])
    expect(await hookWithAnswer(answer)).toEqual({
      status: 0,
      stdout: `${CLOSEOUT_FINISH_UNAVAILABLE}\n`,
    });
});

test(
  "a socket that never answers prints the unavailable block and the hook exits by itself",
  async () => {
    const started = Date.now();
    const ran = await hookWithAnswer(null, 250);
    expect(ran).toEqual({ status: 0, stdout: `${CLOSEOUT_FINISH_UNAVAILABLE}\n` });
    expect(Date.now() - started).toBeLessThan(CLOSEOUT_STOP_TIMEOUT_SECONDS * 1000);
    expect(closeoutStopScript("/tmp/s.sock", process.execPath)).toContain("const WAIT_MS = 25000;");
  },
  (CLOSEOUT_STOP_TIMEOUT_SECONDS + 5) * 1000,
);

async function hookWithAnswer(
  answer: string | null,
  waitMs?: number,
): Promise<{ status: number; stdout: string }> {
  const root = temp();
  const runDirectory = join(root, "run");
  const socketPath = join(runDirectory, "ask-team.sock");
  const installed = await installCloseoutStopHook({
    agent: "claude",
    runDirectory,
    socketPath,
    sourceEnv: {},
    waitMs,
  });
  const requests: string[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      requests.push(chunk);
      if (answer !== null) socket.write(`${answer}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    const child = Bun.spawn([process.execPath, installed?.scriptPath ?? ""], {
      stdin: Buffer.from('{"hook_event_name":"Stop"}'),
      stdout: "pipe",
      timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS * 1000,
      killSignal: "SIGKILL",
    });
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(requests.join("")).toBe('{"id":1,"tool":"closeout_finish","arguments":{}}\n');
    return { status, stdout };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function runScript(scriptPath: string): Promise<{ status: number | null; stdout: string }> {
  const child = spawn(scriptPath) as ChildProcessWithoutNullStreams;
  return new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("exit", (status) => resolve({ status, stdout }));
  });
}

test("a run still loading its policy keeps the session unsettled", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  writeFileSync(join(repo, "src.txt"), "change\n");
  const session = createCloseoutSession(repo, {
    policy: async () => {
      await Bun.sleep(300);
      return workspacePolicyFiles(repo);
    },
  });
  let ran = false;
  const run = session.run("test").then((answer) => {
    ran = true;
    return answer;
  });
  await session.settled();
  expect(ran).toBe(true);
  expect(await run).toBe("test passed.");
});

test.each([0, 1])("the first finish honours skipped checks with exit %i", async (exitCode) => {
  const root = temp();
  const repo = join(root, "repo");
  const marker = join(root, "skipped-ran");
  initRepo(repo);
  mkdirSync(join(repo, ".agents/probes"));
  writeFileSync(join(repo, ".agents/probes/fast.ts"), "process.exit(0);");
  writeFileSync(
    join(repo, ".agents/closeout.yaml"),
    `specVersion: "0.1"
retry: { maxFailedAttemptsPerItem: 1 }
items:
  - { id: test, kind: command, gate: beforePR, exec: ["touch", "${marker}"], timeoutSeconds: 1 }
  - { id: lint, kind: command, gate: beforePR, exec: ["touch", "${marker}"], timeoutSeconds: 1 }
  - { id: other, kind: command, gate: beforePR, exec: ["sh", "-c", "exit ${exitCode}"], timeoutSeconds: 30 }
`,
  );
  writeFileSync(
    join(repo, ".agents/paws.yaml"),
    `version: 1
probes:
  - { id: fast, summary: Test rule, probe: .agents/probes/fast.ts, failOn: P1 }
`,
  );
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
  writeFileSync(join(repo, "src.txt"), "change");
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "candidate"], { cwd: repo });
  const base = spawnSync("git", ["rev-parse", "origin/main"], {
    cwd: repo,
    encoding: "utf8",
  }).stdout.trim();
  const socketPath = join(root, "ask-team.sock");
  const bridge = await startAskTeamBridge({
    socketPath,
    fromCi: ["test"],
    carried: ["lint"],
    closeoutWaitMs: 5000,
    closeoutPolicy: () => checkoutPolicyFiles(repo, base),
    context: { itemId: "ENG-1", runId: "checks", role: "implementer", worktreePath: repo },
    commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
    signal: new AbortController().signal,
  });
  const call = async (tool: string, args = {}) =>
    JSON.parse(await callTool(socketPath, tool, args)).answer as string;
  try {
    expect(JSON.parse(await call("list_checks"))).toMatchObject({
      pending: ["probe:fast", "other"],
      required: expect.arrayContaining([
        expect.objectContaining({ id: "probe:fast", kind: "rule", status: "missing" }),
      ]),
    });
    expect(await call("closeout_finish")).toContain("probe:fast");
    expect(await call("run_check", { id: "probe:fast" })).toBe("probe:fast passed.");
    expect(await call("run_check", { id: "test" })).toContain("taken from CI");
    expect(await call("run_check", { id: "lint" })).toContain("carried");
    await call("run_check", { id: "other" });
    const listing = JSON.parse(await call("list_checks")) as {
      pending: string[];
      required: { id: string; status: string }[];
    };
    expect(listing.pending).toEqual([]);
    expect(Object.fromEntries(listing.required.map(({ id, status }) => [id, status]))).toEqual({
      "probe:fast": "passed",
      test: "from_ci",
      lint: "carried",
      other: exitCode === 0 ? "passed" : "exhausted",
    });
    expect(await call("closeout_finish")).toBe("{}");
    expect(JSON.parse((await bridge.closeoutReport()) ?? "").pending).toEqual([]);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await bridge.close();
  }
});

test("run_check resets Stop refusals", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo, ["test", "-f", "allow-test"]);
  const policyPath = join(repo, ".agents", "closeout.yaml");
  const policy = readFileSync(policyPath, "utf8");
  const other = policy.slice(policy.indexOf("  - id:")).replace("id: test", "id: other");
  writeFileSync(policyPath, policy + other.replace('["test","-f","allow-test"]', '["true"]'));
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  const socketPath = join(root, "run", "ask-team.sock");
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "stop-loop", role: "implementer", worktreePath: repo },
    commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
    signal: new AbortController().signal,
  });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  const call = async (tool: string, args = {}) =>
    JSON.parse(await callTool(socketPath, tool, args)).answer as string;
  const finish = async () => JSON.parse(await call("closeout_finish"));
  const refuseThree = async (check: string) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await finish()).toMatchObject({
        decision: "block",
        reason: expect.stringContaining(check),
      });
      await call("list_checks");
    }
  };
  try {
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repo });
    expect(await finish()).toEqual({});
    writeFileSync(join(repo, "src.txt"), "change\n");
    await refuseThree("test");
    expect(await call("run_check", { id: "test" })).toContain("failed");
    await refuseThree("test");
    writeFileSync(join(repo, "allow-test"), "");
    expect(await call("run_check", { id: "test" })).toBe("test passed.");
    await refuseThree("other");
    expect(await finish()).toEqual({});
    expect(lines.filter((line) => line.includes("stop hook loop ended"))).toEqual([
      "item ENG-1 stop hook loop ended after 3 refusals (pending checks: other)",
    ]);
    const report = JSON.parse((await bridge.closeoutReport()) ?? "") as {
      pending: string[];
      required: { id: string }[];
    };
    expect(report.pending).toEqual(["other"]);
    expect(report.required.find(({ id }) => id === "other")).toMatchObject({
      status: "missing",
    });
  } finally {
    restore();
    await bridge.close();
  }
});

test("the turn-end report waits for a check the agent stopped waiting for", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo, ["sh", "-c", "sleep 1"]);
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  writeFileSync(join(repo, "src.txt"), "change\n");
  const socketPath = join(root, "run", "ask-team.sock");
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "gave-up", role: "implementer", worktreePath: repo },
    commandGuard: {
      hostAccess: true,
      worktree: repo,
      home: join(root, "home"),
      pawsRoot: join(root, "paws"),
    },
    signal: new AbortController().signal,
  });
  try {
    const call = connect(socketPath, () =>
      call.write(`${JSON.stringify({ id: 1, tool: "run_check", arguments: { id: "test" } })}\n`),
    );
    call.on("error", () => undefined);
    await Bun.sleep(300);
    call.destroy();
    const report = JSON.parse((await bridge.closeoutReport()) ?? "") as {
      required: { id: string; status: string; result?: { exitCode: number } }[];
    };
    expect(report.required).toMatchObject([
      { id: "test", status: "passed", result: { exitCode: 0 } },
    ]);
  } finally {
    await bridge.close();
  }
});

for (const exitCode of [0, 1]) {
  test(`long agent check records exit ${exitCode} once after returning running`, async () => {
    const root = temp();
    const repo = join(root, "repo");
    initRepo(repo);
    const marker = join(root, "calls");
    const release = join(root, "release");
    writeTestPolicy(repo, [
      process.execPath,
      "-e",
      `require("fs").appendFileSync(${JSON.stringify(marker)}, "run"); const timer = setInterval(() => { if (require("fs").existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(${exitCode}); } }, 5)`,
    ]);
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
    writeFileSync(join(repo, "src.txt"), "change");
    const socketPath = join(root, "run", "ask-team.sock");
    const bridge = await startAskTeamBridge({
      socketPath,
      closeoutWaitMs: 5,
      context: { itemId: "ENG-1", runId: "long", role: "implementer", worktreePath: repo },
      commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
      signal: new AbortController().signal,
    });
    const call = async (tool: string, args = {}) =>
      JSON.parse(await callTool(socketPath, tool, args)).answer;
    try {
      const running = JSON.parse(await call("run_check", { id: "test" }));
      expect(running).toMatchObject({ status: "running", check: "test" });
      expect(Number.isNaN(Date.parse(running.started_at))).toBe(false);
      expect(JSON.parse(await call("run_check", { id: "test" }))).toEqual(running);
      expect(JSON.parse(await call("list_checks")).running).toEqual([running]);
      writeFileSync(release, "done");
      await bridge.closeoutReport();
      const report = JSON.parse(await call("list_checks"));
      expect(report.running).toEqual([]);
      expect(report.required[0]).toMatchObject({
        status: exitCode === 0 ? "passed" : "failed",
        failed_attempts: exitCode,
      });
      expect(readFileSync(marker, "utf8")).toBe("run");
    } finally {
      writeFileSync(release, "done");
      await bridge.close();
    }
  });
}

for (const exitCode of [0, 1]) {
  test(`notify mode returns at once and hands exit ${exitCode} to the next prompt`, async () => {
    const root = temp();
    const repo = join(root, "repo");
    initRepo(repo);
    const release = join(root, "release");
    writeTestPolicy(repo, [
      process.execPath,
      "-e",
      `const timer = setInterval(() => { if (require("fs").existsSync(${JSON.stringify(release)})) { clearInterval(timer); console.log("detail ${exitCode}"); process.exit(${exitCode}); } }, 5)`,
    ]);
    spawnSync("git", ["add", "."], { cwd: repo });
    spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
    writeFileSync(join(repo, "src.txt"), "change");
    const socketPath = join(root, "run", "ask-team.sock");
    const bridge = await startAskTeamBridge({
      socketPath,
      closeoutCheckResults: "notify",
      context: { itemId: "ENG-1", runId: "notify", role: "implementer", worktreePath: repo },
      commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
      signal: new AbortController().signal,
    });
    expect(bridge.mcpServer.env).toContainEqual({
      name: "PAWS_CLOSEOUT_CHECK_RESULTS",
      value: "notify",
    });
    const call = async (tool: string, args = {}) =>
      JSON.parse(await callTool(socketPath, tool, args)).answer as string;
    try {
      expect(JSON.parse(await call("closeout_finish"))).toMatchObject({
        decision: "block",
        reason: expect.stringContaining("Check test is not finished."),
      });
      expect(await call("run_check", { id: "test" })).toBe(CHECK_STARTED_NOTIFY("test"));
      expect(JSON.parse(await call("list_checks")).running).toMatchObject([{ check: "test" }]);
      for (let attempt = 0; attempt < 5; attempt++)
        expect(await call("closeout_finish")).toBe("{}");
      expect(bridge.checkResults("{}")).toBeUndefined();
      writeFileSync(release, "done");
      await waitFor(async () => JSON.parse(await call("list_checks")).running.length === 0);
      const report = await bridge.closeoutReport();
      const prompt = bridge.checkResults(report) ?? "";
      expect(prompt.split("\n")[0]).toBe(
        exitCode === 0
          ? "test passed."
          : "test failed: test failed (exit 1). Full output: .paws-closeout/test.log",
      );
      if (exitCode === 1) expect(prompt).toContain("detail 1");
      const summary = JSON.parse(prompt.slice(prompt.indexOf("list_checks:\n") + 13));
      expect(summary.running).toEqual([]);
      expect(summary.required[0]).toMatchObject({ id: "test" });
      expect(bridge.checkResults(report)).toBeUndefined();
    } finally {
      writeFileSync(release, "done");
      await bridge.close();
    }
  });
}

test("a check-result prompt keeps the turn's Closeout results and failed attempts", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo, ["test", "-f", "allow-test"]);
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  writeFileSync(join(repo, "src.txt"), "change");
  const carry: CloseoutCarry = {};
  const turn = async (
    runId: string,
    shared: CloseoutCarry,
    work: (call: Call) => Promise<void>,
  ) => {
    const socketPath = join(root, runId, "ask-team.sock");
    const closeoutAbort = new AbortController();
    const bridge = await startAskTeamBridge({
      socketPath,
      closeoutCheckResults: "notify",
      closeoutCarry: shared,
      context: { itemId: "ENG-1", runId, role: "implementer", worktreePath: repo },
      commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
      signal: new AbortController().signal,
      closeoutSignal: closeoutAbort.signal,
    });
    try {
      await work(async (tool, args = {}) =>
        JSON.parse(JSON.parse(await callTool(socketPath, tool, args)).answer),
      );
      await bridge.closeoutReport();
    } finally {
      await bridge.close();
    }
    return closeoutAbort;
  };
  const testCheck = async (call: Call) =>
    (await call("list_checks")).required?.find((item) => item.id === "test");
  await turn("one", carry, async (call) => {
    await callTool(join(root, "one", "ask-team.sock"), "run_check", { id: "test" });
    await waitFor(async () => (await testCheck(call))?.status === "failed");
  });
  await turn("two", carry, async (call) => {
    expect(await testCheck(call)).toMatchObject({ status: "failed", failed_attempts: 1 });
    writeFileSync(join(repo, "allow-test"), "");
    await callTool(join(root, "two", "ask-team.sock"), "run_check", { id: "test" });
    await waitFor(async () => (await testCheck(call))?.status === "passed");
  });
  const stopped = await turn("three", carry, async (call) => {
    expect(await testCheck(call)).toMatchObject({ status: "passed", failed_attempts: 1 });
    expect(await call("closeout_finish")).toEqual({});
  });
  stopped.abort();
  await turn("four", carry, async (call) => {
    expect(await testCheck(call)).toMatchObject({ status: "missing", failed_attempts: 0 });
  });
});

test("short agent check returns its result directly", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeTestPolicy(repo);
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-m", "policy"], { cwd: repo });
  writeFileSync(join(repo, "src.txt"), "change");
  const socketPath = join(root, "run", "ask-team.sock");
  const bridge = await startAskTeamBridge({
    socketPath,
    closeoutWaitMs: 5000,
    context: { itemId: "ENG-1", runId: "short", role: "implementer", worktreePath: repo },
    commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
    signal: new AbortController().signal,
  });
  try {
    expect(JSON.parse(await callTool(socketPath, "run_check", { id: "test" })).answer).toBe(
      "test passed.",
    );
  } finally {
    await bridge.close();
  }
});

for (const shape of ["broad", "dirty", "narrow", "unit"] as const)
  test(`the stop hook with a ${shape} selection runs the test in the turn`, async () => {
    const id = shape === "unit" ? "unit" : "test";
    const root = temp();
    const repo = join(root, "repo");
    initRepo(repo);
    const marker = join(root, "ran");
    const check = `{ id: ${id}, kind: command, gate: beforePR, exec: ["bun", "test"], timeoutSeconds: 60, ci: "test (*)", select: { runner: bun, full_on: ["scripts/**"] } }`;
    writeFileSync(
      join(repo, ".agents", "closeout.yaml"),
      `specVersion: "0.1"\nitems:\n  - ${check}\n`,
    );
    writeFileSync(join(repo, "a.ts"), "export {};\n");
    writeFileSync(
      join(repo, "a.test.ts"),
      `import { test } from "bun:test";\nimport { appendFileSync } from "node:fs";\nimport "./a";\ntest("a", () => appendFileSync(${JSON.stringify(marker)}, "run"));\n`,
    );
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
    git("add", ".");
    git("commit", "-m", "policy");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(repo, "scripts"));
    const committed = ["narrow", "dirty"].includes(shape) ? "a.ts" : "scripts/run.ts";
    writeFileSync(join(repo, committed), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-m", "change");
    if (shape === "dirty") writeFileSync(join(repo, "scripts/later.ts"), "export {};\n");
    const runDirectory = join(root, "run");
    const socketPath = join(runDirectory, "ask-team.sock");
    const bridge = await startAskTeamBridge({
      socketPath,
      context: { itemId: "ENG-1", runId: shape, role: "implementer", worktreePath: repo },
      commandGuard: { hostAccess: true, worktree: repo, home: root, pawsRoot: root },
      signal: new AbortController().signal,
    });
    try {
      const installed = await installCloseoutStopHook({
        agent: "claude",
        runDirectory,
        socketPath,
        sourceEnv: {},
      });
      const finish = async () =>
        JSON.parse((await runScript(installed?.scriptPath ?? "")).stdout) as unknown;
      const call = async (tool: string, args = {}) =>
        JSON.parse(await callTool(socketPath, tool, args)).answer as string;
      expect(await finish()).toEqual({
        decision: "block",
        reason: expect.stringContaining(`Check ${id} is`),
      });
      const report = JSON.parse(await call("list_checks"));
      expect(report.pending).toEqual([id]);
      expect(report.required[0].status).not.toBe("deferred");
      expect(await call("run_check", { id })).toBe(`${id} passed.`);
      expect(readFileSync(marker, "utf8")).toBe("run");
    } finally {
      await bridge.close();
    }
  });

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "paws-closeout-hook-"));
  roots.push(root);
  return root;
}

async function hookAgainst(
  root: string,
  name: string,
  worktree = join(root, "work"),
): Promise<{ status: number | null; stdout: string; tools: string }> {
  mkdirSync(worktree, { recursive: true });
  const runDirectory = join(root, "run");
  const socketPath = join(runDirectory, "ask-team.sock");
  const controller = new AbortController();
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: name, role: "implementer", worktreePath: worktree },
    signal: controller.signal,
  });
  try {
    const installed = await installCloseoutStopHook({
      agent: "claude",
      runDirectory,
      socketPath,
      sourceEnv: {},
    });
    const ran = await runScript(installed?.scriptPath ?? "");
    const tools = bridge.mcpServer.env.find((item) => item.name === "PAWS_HOST_TOOLS")?.value ?? "";
    return { status: ran.status, stdout: ran.stdout, tools };
  } finally {
    await bridge.close();
  }
}

function writeTestPolicy(repo: string, exec: readonly string[] = ["true"]): void {
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ${JSON.stringify(exec)}`,
      "    timeoutSeconds: 30",
      "",
    ].join("\n"),
  );
}

function initRepo(root: string): void {
  mkdirSync(join(root, ".agents"), { recursive: true });
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}

test("a code task's first finish asks for open_pull_request and the second finish ends", async () => {
  const root = temp();
  const runs = await finishTwice(root, false);
  expect(JSON.parse(runs[0] ?? "")).toEqual({
    decision: "block",
    reason:
      "Cannot finish yet. Commit your work, then call open_pull_request with a title and a description. If this task needs no code change, say why and finish.",
  });
  expect(runs[1]).toBe("{}");
});

test("finish ends right away once the agent called open_pull_request", async () => {
  const root = temp();
  expect(await finishTwice(root, true)).toEqual(["{}", "{}"]);
});

async function finishTwice(root: string, openFirst: boolean): Promise<string[]> {
  const worktree = join(root, "work");
  mkdirSync(worktree, { recursive: true });
  const runDirectory = join(root, "run");
  const socketPath = join(runDirectory, "ask-team.sock");
  const controller = new AbortController();
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "pr", role: "implementer", worktreePath: worktree },
    pullRequest: { async update() {} },
    signal: controller.signal,
  });
  try {
    if (openFirst)
      await callTool(socketPath, "open_pull_request", { title: "Change", body: "Why." });
    const installed = await installCloseoutStopHook({
      agent: "claude",
      runDirectory,
      socketPath,
      sourceEnv: {},
    });
    const first = await runScript(installed?.scriptPath ?? "");
    const second = await runScript(installed?.scriptPath ?? "");
    return [first.stdout.trim(), second.stdout.trim()];
  } finally {
    await bridge.close();
  }
}

function callTool(
  socketPath: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () =>
      socket.write(`${JSON.stringify({ id: 1, tool, arguments: args })}\n`),
    );
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("error", reject);
    socket.on("end", () => resolve(data));
  });
}

test("a later turn keeps a file Codex wrote over a linked entry in the run's home", async () => {
  const root = temp();
  const source = join(root, "source-codex");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "turn_metadata_1.sqlite"), "shared");
  const runDirectory = join(root, "run");
  const install = () => installCodexRunHome({ runDirectory, sourceEnv: { CODEX_HOME: source } });
  const overlay = (await install()).CODEX_HOME ?? "";
  const entry = join(overlay, "turn_metadata_1.sqlite");
  rmSync(entry);
  writeFileSync(entry, "this run");
  await install();
  expect(lstatSync(entry).isSymbolicLink()).toBe(false);
  expect(readFileSync(entry, "utf8")).toBe("this run");
  expect(readFileSync(join(source, "turn_metadata_1.sqlite"), "utf8")).toBe("shared");
});

test("overlay propagates unexpected source errors without logging them twice", async () => {
  const root = temp();
  const source = join(root, "source");
  const skills = join(root, "skills");
  mkdirSync(skills);
  writeFileSync(source, "not a directory");
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    await expect(
      installCodexRunHome({
        runDirectory: join(root, "run"),
        sourceEnv: { CODEX_HOME: source },
        codexSkills: skills,
      }),
    ).rejects.toThrow();
    expect(lines).toEqual([]);
  } finally {
    restore();
  }
});

test("with review_first the turn waits only for fast commands", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  const policy = (reviewFirst: boolean) =>
    writeFileSync(
      join(repo, ".agents", "closeout.yaml"),
      [
        'specVersion: "0.1"',
        ...(reviewFirst ? ["review_first: {}"] : []),
        "items:",
        "  - id: lint",
        "    kind: command",
        "    gate: beforePR",
        '    exec: ["true"]',
        "    timeoutSeconds: 120",
        "    fast: true",
        "  - id: behaviors-changed",
        "    kind: command",
        "    gate: beforePR",
        '    exec: ["false"]',
        "    timeoutSeconds: 60",
        ...(reviewFirst
          ? ["  - id: screenshot", "    kind: evidence", "    gate: beforePR", "    media: [image]"]
          : []),
        "",
      ].join("\n"),
    );
  policy(false);
  writeFileSync(join(repo, "src.txt"), "change\n");
  const session = createCloseoutSession(repo, { policy: async () => workspacePolicyFiles(repo) });
  const plain = JSON.parse(await session.report()) as {
    pending: string[];
    required: { id: string; fast?: boolean }[];
  };
  expect(plain.pending).toEqual(["behaviors-changed", "lint"]);
  expect(plain.required.map(({ id, fast }) => [id, fast])).toEqual([
    ["lint", true],
    ["behaviors-changed", false],
  ]);
  policy(true);
  expect((JSON.parse(await session.report()) as { pending: string[] }).pending).toEqual(["lint"]);
  const state = {};
  const finish = () =>
    finishAnswer(
      session,
      { itemId: "ENG-1", worktreePath: repo },
      new AbortController().signal,
      state,
    );
  expect(await finish()).not.toBe("{}");
  expect(await session.run("lint")).toBe("lint passed.");
  expect((JSON.parse(await session.report()) as { pending: string[] }).pending).toEqual([]);
  expect(await finish()).toBe("{}");
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(await session.run("behaviors-changed")).toContain("behaviors-changed failed");
  }
  const after = JSON.parse(await session.report()) as {
    pending: string[];
    blocked: string | null;
    required: { id: string; status: string }[];
  };
  expect(after.pending).toEqual([]);
  expect(after.blocked).toBeNull();
  expect(after.required.find((item) => item.id === "behaviors-changed")?.status).toBe("exhausted");
  expect(await finish()).toBe("{}");
});

test("with review_first an exhausted fast check ends the turn while a slow one is unrun", async () => {
  const root = temp();
  const repo = join(root, "repo");
  initRepo(repo);
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "review_first: {}",
      "items:",
      "  - id: lint",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["false"]',
      "    timeoutSeconds: 30",
      "    fast: true",
      "  - id: heavy",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["true"]',
      "    timeoutSeconds: 30",
      "",
    ].join("\n"),
  );
  writeFileSync(join(repo, "src.txt"), "change\n");
  const session = createCloseoutSession(repo, { policy: async () => workspacePolicyFiles(repo) });
  for (let attempt = 0; attempt < 3; attempt++) await session.run("lint");
  const report = JSON.parse(await session.report()) as {
    pending: string[];
    required: { id: string; status: string; holds_turn?: boolean }[];
  };
  expect(report.pending).toEqual([]);
  expect(report.required.map(({ id, status, holds_turn }) => [id, status, holds_turn])).toEqual([
    ["lint", "exhausted", undefined],
    ["heavy", "missing", false],
  ]);
  const finish = () =>
    finishAnswer(
      session,
      { itemId: "ENG-1", worktreePath: repo },
      new AbortController().signal,
      {},
    );
  expect(await finish()).toBe("{}");
});

test.each([linkSync, symlinkSync])(
  "a recovered hook file never overwrites its previous target (%p)",
  async (link) => {
    const root = temp();
    const overlay = join(root, "codex");
    mkdirSync(overlay);
    const sentinel = join(root, "sentinel");
    writeFileSync(sentinel, "original");
    link(sentinel, join(overlay, "hooks.json"));
    await installCloseoutStopHook({
      agent: "codex",
      codexTurnHome: overlay,
      runDirectory: join(root, "run"),
      socketPath: join(root, "ask.sock"),
      sourceEnv: { HOME: root },
    });
    expect(readFileSync(sentinel, "utf8")).toBe("original");
    expect(lstatSync(join(overlay, "hooks.json")).nlink).toBe(1);
  },
);
