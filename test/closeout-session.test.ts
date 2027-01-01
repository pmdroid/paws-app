import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { setJournalSink } from "../src/journal";
import { closeoutPrompt, implementPrompt } from "../src/loop/agents";

const roots: string[] = [];

const local = (root: string) => ({ policy: async () => workspacePolicyFiles(root) });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("implement prompts tell the agent to call list_checks", () => {
  const text = closeoutPrompt();
  expect(text).toContain("list_checks");
  expect(text).toContain("run_check");
  expect(text).not.toContain("get_closeout");
  expect(text).not.toContain("run_closeout");
  expect(text).toContain("pending");
  expect(text).toContain("To have a failed check pass anyway, call request_bypass");
  expect(text).toContain(
    "When list_checks shows a broken rule, fix it unless the break is intended. If it is intended, say so and why in the final response.",
  );
  expect(implementPrompt({ identifier: "ENG-1", title: "Add the tool" })).toContain(text);
});

test("list_checks reports path matches and run_check runs the pending id", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("engine", ["true"], "src/**"),
    command("docs", ["true"], "docs/**"),
    review("src/**"),
  ]);
  writeSetup(root, "true");
  const session = createCloseoutSession(root, local(root));
  const policyOnly = JSON.parse(await session.report()) as Report;
  expect(policyOnly.pending).toEqual(["prepare"]);
  expect(policyOnly.required.map((item) => item.id)).toEqual(["prepare"]);

  writeFileSync(join(root, "docs", "note.md"), "note\n");
  const docs = JSON.parse(await session.report()) as Report;
  expect(docs.pending).toEqual(["prepare", "docs"]);
  expect(docs.required.map((item) => item.id)).toEqual(["prepare", "docs"]);
  expect(docs.blocked).toBeNull();

  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const src = JSON.parse(await session.report()) as Report;
  expect(src.pending).toEqual(["prepare", "engine", "docs"]);
  expect(src.required.map((item) => item.id)).toEqual(["prepare", "engine", "docs", "review"]);
  const engine = src.required.find((item) => item.id === "engine");
  const reviewed = src.required.find((item) => item.id === "review");
  expect(engine).toMatchObject({
    kind: "command",
    hint: "Run true",
    matched_paths: ["src/main.ts"],
    status: "missing",
    failed_attempts: 0,
    remaining_attempts: 3,
    retry_scope: null,
    different_model: false,
  });
  expect(reviewed).toMatchObject({
    kind: "review",
    hint: "Review using .agents/skills/review/SKILL.md",
    matched_paths: ["src/main.ts"],
    status: "missing",
    different_model: true,
  });
  expect(src.pending).not.toContain("review");

  expect(await session.run("engine")).toBe("engine passed.");
  expect(await session.run("review")).toContain("independent reviewer");
  const passed = JSON.parse(await session.report()) as Report;
  expect(passed.pending).toEqual(["docs"]);
  expect(passed.required.find((item) => item.id === "prepare")?.status).toBe("passed");
  expect(passed.required.find((item) => item.id === "engine")?.status).toBe("passed");
  expect(passed.required.find((item) => item.id === "review")?.status).toBe("missing");

  writeFileSync(join(root, "src", "main.ts"), "export const value = 2;\n");
  const stale = JSON.parse(await session.report()) as Report;
  expect(stale.required.find((item) => item.id === "engine")?.status).toBe("stale");
  expect(stale.required.find((item) => item.id === "prepare")?.status).toBe("passed");
  expect(stale.pending).toEqual(["engine", "docs"]);
});

test("review reports expose both configured limits rather than an ordinary remaining scalar", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "retry:",
    "  maxFailedAttemptsPerItem: 3",
    "  scope: task",
    "  maxFailedReviewAttempts: 12",
    "items:",
    review("src/**"),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "changed\n");
  const report = JSON.parse(await createCloseoutSession(root, local(root)).report());
  expect(report.required[0]).toMatchObject({
    remaining_attempts: null,
    retry_limits: { max_failed_attempts_per_key: 3, max_failed_review_attempts: 12 },
  });
});

test("a path miss is not required and is not run", async () => {
  const root = initRepo();
  const mark = join(root, "ran.txt");
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command(
      "engine",
      [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, "x")`],
      "src/**",
    ),
  ]);
  writeFileSync(join(root, "docs", "note.md"), "note\n");
  const session = createCloseoutSession(root, local(root));
  const report = JSON.parse(await session.report()) as Report;
  expect(report.required).toEqual([]);
  expect(await session.run("engine")).toBe("Check engine is not required for the current changes.");
  expect(() => readFileSync(mark, "utf8")).toThrow();
});

test("exhausted retries block another run", async () => {
  const root = initRepo();
  const mark = join(root, "runs.txt");
  writePolicy(root, [
    'specVersion: "0.1"',
    "retry:",
    "  maxFailedAttemptsPerItem: 2",
    "  scope: candidate",
    "items:",
    command("failing", [
      process.execPath,
      "-e",
      `require("fs").appendFileSync(${JSON.stringify(mark)}, "x"); process.exit(1)`,
    ]),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const session = createCloseoutSession(root, local(root));
  expect(await session.run("failing")).toContain("failing failed");
  const once = JSON.parse(await session.report()) as Report;
  expect(once.required[0]).toMatchObject({
    status: "failed",
    failed_attempts: 1,
    remaining_attempts: 1,
    retry_scope: "candidate",
  });
  expect(once.blocked).toBeNull();
  expect(await session.run("failing")).toContain("failing failed");
  const twice = JSON.parse(await session.report()) as Report;
  expect(twice.required[0]?.status).toBe("exhausted");
  expect(twice.pending).toEqual([]);
  expect(twice.blocked).toContain("Check failing is exhausted");
  expect(await session.run("failing")).toContain("exhausted");
  expect(readFileSync(mark, "utf8")).toBe("xx");
});

test("a failed check keeps its full output in an ignored log without staling other checks", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("quick", ["true"]),
    command("noisy", [
      process.execPath,
      "-e",
      'console.log("expected 1, received 2"); console.log("ok\\n".repeat(20000)); process.exit(1)',
    ]),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const session = createCloseoutSession(root, local(root));
  expect(await session.run("quick")).toBe("quick passed.");
  const failed = await session.run("noisy");
  expect(failed).not.toContain("expected 1, received 2");
  expect(failed).toContain("Full output: .paws-closeout/noisy.log");
  expect(readFileSync(join(root, ".paws-closeout", "noisy.log"), "utf8")).toStartWith(
    "expected 1, received 2\n",
  );
  const report = JSON.parse(await session.report()) as Report;
  expect(report.required.find((item) => item.id === "quick")?.status).toBe("passed");
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  expect(status.stdout).not.toContain(".paws-closeout");
});

test("a denied command does not spawn and does not count as a failure", async () => {
  const root = initRepo();
  const mark = join(root, "ran.txt");
  let allow = false;
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("failing", [
      process.execPath,
      "-e",
      `require("fs").appendFileSync(${JSON.stringify(mark)}, "x"); process.exit(1)`,
    ]),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const session = createCloseoutSession(root, {
    ...local(root),
    allowCommand() {
      if (!allow) throw new Error("path is under ~/.ssh");
    },
  });
  expect(await session.run("failing")).toBe("path is under ~/.ssh");
  expect(() => readFileSync(mark, "utf8")).toThrow();
  const denied = JSON.parse(await session.report()) as Report;
  expect(denied.required[0]).toMatchObject({ status: "missing", failed_attempts: 0 });
  allow = true;
  expect(await session.run("failing")).toContain("failing failed");
  const failed = JSON.parse(await session.report()) as Report;
  expect(failed.required[0]).toMatchObject({ status: "failed", failed_attempts: 1 });
  expect(readFileSync(mark, "utf8")).toBe("x");
});

test("abort kills the closeout process group without counting a failure", async () => {
  const root = initRepo();
  const mark = join(root, "pid.txt");
  const script = [
    'const {spawn}=require("child_process");',
    'const fs=require("fs");',
    'const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});',
    `fs.writeFileSync(${JSON.stringify(mark)}, process.pid+"\\n"+child.pid);`,
    "setInterval(()=>{},1000);",
  ].join("");
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("hang", [process.execPath, "-e", script]),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const controller = new AbortController();
  const session = createCloseoutSession(root, { ...local(root), signal: controller.signal });
  try {
    const pending = session.run("hang");
    const recorded = await waitForText(mark);
    const ids = recorded
      .trim()
      .split("\n")
      .map((value) => Number(value));
    const leader = ids[0] ?? 0;
    const grandchild = ids[1] ?? 0;
    expect(leader).toBeGreaterThan(0);
    expect(grandchild).toBeGreaterThan(0);
    controller.abort();
    expect(await pending).toBe("hang was cancelled.");
    await waitFor(() => !alive(leader) && !alive(grandchild));
    const report = JSON.parse(await session.report()) as Report;
    expect(report.required[0]).toMatchObject({ status: "missing", failed_attempts: 0 });
  } finally {
    controller.abort();
  }
});

test("a check finishes when it exits even if a detached child keeps its output open", async () => {
  const root = initRepo();
  const mark = join(root, "pid.txt");
  const script = [
    'const {spawn}=require("child_process");',
    'const child=spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{detached:true,stdio:["ignore","inherit","inherit"]});',
    `require("fs").writeFileSync(${JSON.stringify(mark)}, process.pid+"\\n"+child.pid);`,
    "child.unref();",
  ].join("");
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("leaky", [process.execPath, "-e", script]),
  ]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const session = createCloseoutSession(root, local(root));
  const started = Date.now();
  try {
    expect(await session.run("leaky")).toContain("passed");
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    const leaked = Number(readProcessIds(mark)?.trim().split("\n")[1] ?? 0);
    if (leaked > 0 && alive(leaked)) process.kill(leaked, "SIGKILL");
  }
});

test("committed changes since origin/main stay required", async () => {
  const root = initRepo();
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  git(root, ["add", "src/main.ts"]);
  git(root, ["commit", "-m", "engine"]);
  writePolicy(root, ['specVersion: "0.1"', "items:", command("engine", ["true"], "src/**")]);
  const report = JSON.parse(await createCloseoutSession(root, local(root)).report()) as Report;
  expect(report.pending).toEqual(["engine"]);
  expect(report.required[0]?.matched_paths).toEqual(["src/main.ts"]);
  expect(report.blocked).toBeNull();
});

test("a missing merge base blocks the report", async () => {
  const root = initRepo();
  git(root, ["update-ref", "-d", "refs/remotes/origin/main"]);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  writePolicy(root, ['specVersion: "0.1"', "items:", command("engine", ["true"])]);
  const session = createCloseoutSession(root, local(root));
  const report = JSON.parse(await session.report()) as Report;
  expect(report.required).toEqual([]);
  expect(report.pending).toEqual([]);
  expect(report.blocked).toBe("changed paths are unavailable");
  expect(await session.run("engine")).toBe("changed paths are unavailable");
});

test("an exhausted setup step is not spawned for a later command", async () => {
  const root = initRepo();
  const mark = join(root, "setup-runs.txt");
  writePolicy(root, [
    'specVersion: "0.1"',
    "retry:",
    "  maxFailedAttemptsPerItem: 1",
    "  scope: candidate",
    "items:",
    command("engine", ["true"]),
  ]);
  writeSetup(root, `printf s >> ${mark}; exit 1`);
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  const session = createCloseoutSession(root, local(root));
  expect(await session.run("engine")).toContain("prepare failed");
  expect(readFileSync(mark, "utf8")).toBe("s");
  expect(await session.run("engine")).toContain("prepare failed");
  expect(readFileSync(mark, "utf8")).toBe("ss");
  const blocked = JSON.parse(await session.report()) as Report;
  expect(blocked.required.find((item) => item.id === "prepare")?.status).toBe("exhausted");
  expect(blocked.pending).not.toContain("prepare");
  expect(await session.run("engine")).toContain("Check prepare is exhausted");
  expect(readFileSync(mark, "utf8")).toBe("ss");
});

test("a broken policy blocks the report", async () => {
  const root = initRepo();
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".agents", "closeout.yaml"), 'specVersion: "0.1"\nitems: {}\n');
  const report = JSON.parse(await createCloseoutSession(root, local(root)).report()) as Report;
  expect(report.required).toEqual([]);
  expect(report.pending).toEqual([]);
  expect(report.blocked).toEqual(expect.any(String));
});

type Report = {
  required: Array<{
    id: string;
    kind: string;
    hint: string;
    matched_paths: string[];
    status: string;
    failed_attempts: number;
    remaining_attempts: number | null;
    retry_scope: string | null;
    different_model: boolean;
  }>;
  pending: string[];
  blocked: string | null;
  bypassed: boolean;
};

function initRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "paws-closeout-session-"));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "README.md"), "hello\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-m", "init"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}

function writePolicy(root: string, lines: string[]): void {
  mkdirSync(join(root, ".agents", "skills", "review"), { recursive: true });
  writeFileSync(join(root, ".agents", "skills", "review", "SKILL.md"), "# Review\n");
  writeFileSync(join(root, ".agents", "closeout.yaml"), `${lines.join("\n")}\n`);
}

function writeSetup(root: string, run: string): void {
  writeFileSync(
    join(root, ".agents", "paws.yaml"),
    `version: 1\nsetup:\n  - { id: prepare, run: ${JSON.stringify(run)}, timeout: 30s }\n`,
  );
}

function command(id: string, exec: string[], pattern?: string): string {
  const paths = pattern === undefined ? "" : `    paths: [${JSON.stringify(pattern)}]\n`;
  return `  - id: ${id}\n    kind: command\n    gate: beforePR\n    exec: ${JSON.stringify(exec)}\n    timeoutSeconds: 30\n${paths}`.trimEnd();
}

function review(pattern: string): string {
  return [
    "  - id: review",
    "    kind: review",
    "    gate: beforePR",
    "    skill: .agents/skills/review/SKILL.md",
    "    independence:",
    "      differentSession: true",
    "      differentModel: true",
    "    failOn: P0",
    `    paths: [${JSON.stringify(pattern)}]`,
  ].join("\n");
}

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return false;
  }
}

async function waitForText(path: string): Promise<string> {
  const started = Date.now();
  for (;;) {
    const text = readProcessIds(path);
    if (text !== undefined) return text;
    if (Date.now() - started > 5_000) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function readProcessIds(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8");
    if (text.includes("\n") && !text.endsWith("undefined")) return text;
  } catch {
    return undefined;
  }
  return undefined;
}

async function waitFor(ready: () => boolean): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (ready()) return;
    if (Date.now() - started > 2_000) throw new Error("timed out waiting for the process group");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

test("session report transports real command streams, duration and timeout for the checked commit", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("output", [
      process.execPath,
      "-e",
      'console.log("real stdout"); console.error("real stderr"); await Bun.sleep(25)',
    ]),
  ]);
  const session = createCloseoutSession(root, local(root));
  await session.run("output");
  const report = JSON.parse(await session.report());
  expect(report.required[0].result).toMatchObject({
    argv: [
      process.execPath,
      "-e",
      'console.log("real stdout"); console.error("real stderr"); await Bun.sleep(25)',
    ],
    head: spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim(),
    exitCode: 0,
    timeoutSeconds: 30,
    stdout: "real stdout\n",
    stderr: "real stderr\n",
    timedOut: false,
    truncated: false,
  });
  expect(report.required[0].result.durationMs).toBeGreaterThanOrEqual(25);
  writeFileSync(join(root, "README.md"), "changed");
  expect(JSON.parse(await session.report()).required[0].result).toBeUndefined();
});

test("large session output stays within the remote report budget and marks truncation", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("output", [
      process.execPath,
      "-e",
      'console.log("多".repeat(100000)); console.error("末尾")',
    ]),
  ]);
  const session = createCloseoutSession(root, local(root));
  await session.run("output");
  const text = await session.report();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(60000);
  const result = JSON.parse(text).required[0].result;
  expect(result.truncated).toBe(true);
  expect(result.stderr).toContain("末尾");
});

test("a change to many files keeps the report within the remote budget by shortening matched paths", async () => {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    ...["lint", "format", "typecheck", "test"].map((id) => command(id, ["true"], "src/**")),
  ]);
  for (let index = 0; index < 1500; index++)
    writeFileSync(
      join(root, "src", `module-${String(index).padStart(4, "0")}-with-a-long-name.ts`),
      "x\n",
    );
  const session = createCloseoutSession(root, local(root));
  const text = await session.report();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(60000);
  const report = JSON.parse(text) as {
    pending: string[];
    required: { id: string; matched_paths: string[]; matched_paths_omitted?: number }[];
  };
  expect(report.pending).toEqual(["lint", "format", "typecheck", "test"]);
  for (const entry of report.required) {
    expect(entry.matched_paths).toHaveLength(20);
    expect(entry.matched_paths_omitted).toBe(1480);
  }
});

const PRINTS_2KB = [process.execPath, "-e", 'process.stdout.write("x".repeat(2048))'];

function wideChange(exec: string[], checks = 60): string {
  const root = initRepo();
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    ...Array.from({ length: checks }, (_, index) => command(`check-${index}`, exec, "src/**")),
  ]);
  for (let index = 0; index < 200; index++)
    writeFileSync(
      join(root, "src", `${"m".repeat(69)}-${String(index).padStart(3, "0")}.ts`),
      "x\n",
    );
  return root;
}

test("60 checks on 200 long paths with no output fit the remote budget and count the omitted paths", async () => {
  const root = wideChange(["true"]);
  const text = await createCloseoutSession(root, local(root)).report();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(60000);
  const report = JSON.parse(text);
  expect(report.required).toHaveLength(60);
  for (const entry of report.required)
    expect(entry.matched_paths.length + entry.matched_paths_omitted).toBe(200);
});

test("a wide report empties every stream before it keeps fewer than 20 matched paths", async () => {
  const root = wideChange(PRINTS_2KB);
  const text = await createCloseoutSession(root, local(root)).runRemaining();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(60000);
  for (const entry of JSON.parse(text).required) {
    expect(entry.matched_paths.length).toBeLessThan(20);
    expect(entry.result).toMatchObject({ stdout: "", truncated: true });
  }
}, 60_000);

test("trimming a wide report leaves the fields the host compares as they ran", async () => {
  const root = wideChange(PRINTS_2KB, 30);
  const probe = `process.stdout.write("x".repeat(2048));\n`;
  mkdirSync(join(root, ".agents", "probes"), { recursive: true });
  writeFileSync(join(root, ".agents", "probes", "rule.ts"), probe);
  writeFileSync(
    join(root, ".agents", "paws.yaml"),
    [
      "version: 1",
      "probes:",
      "  - id: api-contract",
      "    summary: No removed field.",
      "    probe: .agents/probes/rule.ts",
      "    failOn: P1",
      "    onFail: approve",
    ].join("\n"),
  );
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const commit = head.stdout.trim();
  const text = await createCloseoutSession(root, local(root)).runRemaining();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(60000);
  const report = JSON.parse(text);
  for (const entry of report.required) {
    expect(entry.matched_paths.length).toBeLessThan(20);
    expect(entry.result).toMatchObject({
      argv: PRINTS_2KB,
      head: commit,
      exitCode: 0,
      timeoutSeconds: 30,
    });
  }
  expect(report.rules[0].result).toMatchObject({
    argv: ["bun", ".agents/probes/rule.ts", "--base", commit, "--head", commit, "--repo", "."],
    head: commit,
    probeSha256: createHash("sha256").update(probe).digest("hex"),
    exitCode: 0,
    timeoutSeconds: 120,
    stdout: "",
    truncated: true,
  });
});

test("runRemaining rejects with the size and the three largest fields when the report cannot fit", async () => {
  const root = wideChange(["true", "x".repeat(2048)]);
  const session = createCloseoutSession(root, local(root));
  await expect(session.runRemaining()).rejects.toThrow(
    /^Closeout report too large \(\d+ bytes; largest: required\.hint, [a-z_.]+, [a-z_.]+\)$/,
  );
});

test("a deleted file in the change is fingerprinted as missing without a journal line", async () => {
  const root = initRepo();
  writePolicy(root, ['specVersion: "0.1"', "items:", command("check", ["true"], "README.md")]);
  rmSync(join(root, "README.md"));
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const session = createCloseoutSession(root, local(root));
    expect(await session.run("check")).toBe("check passed.");
    expect(JSON.parse(await session.report()).required[0]).toMatchObject({
      matched_paths: ["README.md"],
      status: "passed",
    });
  } finally {
    restore();
  }
  expect(lines.filter((line) => line.includes("fileMark"))).toEqual([]);
});

function rulesFirstRepo(probeExit: number): { root: string; marks: string } {
  const root = initRepo();
  const marks = mkdtempSync(join(tmpdir(), "paws-closeout-marks-"));
  roots.push(marks);
  mkdirSync(join(root, ".agents", "probes"), { recursive: true });
  writeFileSync(
    join(root, ".agents", "probes", "rule.ts"),
    `require("node:fs").appendFileSync(${JSON.stringify(join(marks, "probe"))}, "x");\nprocess.exit(${probeExit});\n`,
  );
  writePolicy(root, [
    'specVersion: "0.1"',
    "items:",
    command("check", [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(join(marks, "check"))}, "ran")`,
    ]),
  ]);
  writeFileSync(
    join(root, ".agents", "paws.yaml"),
    [
      "version: 1",
      "probes:",
      "  - id: api-contract",
      "    summary: No removed field.",
      "    probe: .agents/probes/rule.ts",
      "    failOn: P1",
      "    onFail: approve",
    ].join("\n"),
  );
  writeFileSync(join(root, "src", "main.ts"), "export const value = 1;\n");
  return { root, marks };
}

const probeRuns = (marks: string) => {
  try {
    return readFileSync(join(marks, "probe"), "utf8").length;
  } catch {
    return 0;
  }
};

const checkRan = (marks: string) => {
  try {
    return readFileSync(join(marks, "check"), "utf8") === "ran";
  } catch {
    return false;
  }
};

type RuleReport = Report & {
  rules?: Array<{ id: string; result?: { exitCode: number | null } }>;
};

test("rules first: a broken rule empties pending, blocks the report and refuses the checks", async () => {
  const { root, marks } = rulesFirstRepo(1);
  const session = createCloseoutSession(root, { ...local(root), rulesFirst: true });

  const first = JSON.parse(await session.report()) as RuleReport;
  expect(first.rules?.[0]).toMatchObject({ id: "api-contract", result: { exitCode: 1 } });
  expect(first.pending).toEqual([]);
  expect(first.blocked).toContain("Rule api-contract broke");
  expect(await session.run("check")).toBe(first.blocked!);
  expect(checkRan(marks)).toBe(false);

  await session.report({ probes: true });
  expect(probeRuns(marks)).toBe(1);
});

test("without rules first a failing rule leaves the checks pending and runnable", async () => {
  const { root, marks } = rulesFirstRepo(1);
  const session = createCloseoutSession(root, local(root));

  const report = JSON.parse(await session.report()) as RuleReport;
  expect(report.pending).toEqual(["check"]);
  expect(report.blocked).toBeNull();
  expect(report.rules?.[0]?.result).toBeUndefined();
  expect(probeRuns(marks)).toBe(0);
  expect(await session.run("check")).toBe("check passed.");
  expect(checkRan(marks)).toBe(true);
});

test("rules first: a passing rule leaves pending alone and probes once per commit", async () => {
  const { root, marks } = rulesFirstRepo(0);
  const session = createCloseoutSession(root, { ...local(root), rulesFirst: true });

  for (let call = 0; call < 3; call++) {
    const report = JSON.parse(await session.report()) as RuleReport;
    expect(report.pending).toEqual(["check"]);
    expect(report.blocked).toBeNull();
    expect(report.rules?.[0]?.result?.exitCode).toBe(0);
  }
  expect(await session.run("check")).toBe("check passed.");
  await session.report({ probes: true });
  expect(probeRuns(marks)).toBe(1);

  writeFileSync(join(root, "src", "main.ts"), "export const value = 2;\n");
  await session.report();
  expect(probeRuns(marks)).toBe(2);
});

test("an agent turn probes rules only once the command checks pass, and a break leaves pending alone", async () => {
  const { root, marks } = rulesFirstRepo(1);
  const session = createCloseoutSession(root, local(root));

  const before = JSON.parse(await session.report({ progress: true, probes: true })) as RuleReport;
  expect(before.rules?.[0]?.result).toBeUndefined();
  expect(before.pending).toEqual(["check"]);
  expect(probeRuns(marks)).toBe(0);
  expect(await session.run("check")).toBe("check passed.");
  expect(checkRan(marks)).toBe(true);

  const report = JSON.parse(await session.report({ progress: true, probes: true })) as RuleReport;
  expect(report.rules).toHaveLength(1);
  expect(report.rules?.[0]).toMatchObject({ id: "api-contract", result: { exitCode: 1 } });
  expect(report.pending).toEqual([]);
  expect(report.blocked).toBeNull();
});

test("an agent turn probes once per commit and again after an edit changes the fingerprint", async () => {
  const { root, marks } = rulesFirstRepo(0);
  const session = createCloseoutSession(root, local(root));
  expect(await session.run("check")).toBe("check passed.");

  for (let call = 0; call < 2; call++) {
    const report = JSON.parse(await session.report({ probes: true })) as RuleReport;
    expect(report.rules?.[0]?.result?.exitCode).toBe(0);
  }
  expect(probeRuns(marks)).toBe(1);

  writeFileSync(join(root, "src", "main.ts"), "export const value = 2;\n");
  expect(await session.run("check")).toBe("check passed.");
  const edited = JSON.parse(await session.report({ probes: true })) as RuleReport;
  expect(edited.rules?.[0]?.result?.exitCode).toBe(0);
  expect(probeRuns(marks)).toBe(2);
});
