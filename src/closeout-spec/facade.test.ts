import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJournalSink } from "../journal";
import { waitFor } from "../../test/wait-for";
import {
  candidatePolicyDigests,
  createGitReader,
  decision,
  diskMirrorMain,
  mainFixBudget,
  mainNarrowAfterLines,
  mainTestChecks,
  mergeResultPolicyError,
  repositorySkillNames,
  run as runChecks,
} from "./facade";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function slowGit(): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), "paws-slow-git-"));
  temps.push(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 10\n");
  chmodSync(join(bin, "git"), 0o755);
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

test.each(["fetchOriginMain", "lsRemoteOriginMain"] as const)(
  "%s keeps the event loop running while git is slow and fails at the timeout",
  async (method) => {
    const repo = mkdtempSync(join(tmpdir(), "paws-slow-git-repo-"));
    temps.push(repo);
    const git = createGitReader({ env: slowGit(), fetchTimeoutMs: 500, remoteTimeoutMs: 500 });
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    try {
      const result = await git[method](repo);
      expect(result).toEqual({ ok: false, stderr: "spawn git ETIMEDOUT" });
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(10);
    expect(Date.now() - started).toBeLessThan(5_000);
  },
);

test("fetchOriginMain runs one fetch at a time in a repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-fetch-order-"));
  temps.push(root);
  const repo = join(root, "repo");
  const run = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  run("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  run("clone", "-q", join(root, "origin.git"), repo);
  run(
    "-C",
    repo,
    "-c",
    "user.name=A",
    "-c",
    "user.email=a@b.c",
    "commit",
    "--allow-empty",
    "-qm",
    "a",
  );
  run("-C", repo, "push", "-q", "origin", "HEAD:main");
  const head = run("-C", repo, "rev-parse", "HEAD");
  const bin = join(root, "bin");
  const log = join(root, "fetches.log");
  mkdirSync(bin);
  const path = process.env.PATH ?? "";
  const wrapper = `echo start >> ${log}; sleep 0.3; PATH="${path}" git "$@"; s=$?; echo end >> ${log}; exit $s`;
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${wrapper}\n`);
  chmodSync(join(bin, "git"), 0o755);
  const git = createGitReader({ env: { ...process.env, PATH: `${bin}:${path}` } });
  const fetched = await Promise.all([1, 2, 3].map(() => git.fetchOriginMain(repo)));
  expect(fetched).toEqual([1, 2, 3].map(() => ({ ok: true, commit: head })));
  expect(readFileSync(log, "utf8").split(/\s+/).join(" ").trim()).toBe(
    "start end start end start end",
  );
});

test("fetchOriginMain reads its own ref when another fetch runs before the read", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-fetch-own-ref-"));
  temps.push(root);
  const repo = join(root, "repo");
  const run = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  const commit = (message: string) =>
    run(
      "-C",
      repo,
      "-c",
      "user.name=A",
      "-c",
      "user.email=a@b.c",
      "commit",
      "--allow-empty",
      "-qm",
      message,
    );
  run("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  run("clone", "-q", join(root, "origin.git"), repo);
  commit("a");
  run("-C", repo, "push", "-q", "origin", "HEAD:main");
  const head = run("-C", repo, "rev-parse", "HEAD");
  commit("b");
  run("-C", repo, "push", "-q", "origin", "HEAD:refs/heads/other");
  expect(run("-C", repo, "rev-parse", "HEAD")).not.toBe(head);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const path = process.env.PATH ?? "";
  const wrapper = `PATH="${path}" git "$@"; s=$?; PATH="${path}" git fetch -q --no-tags origin refs/heads/other; exit $s`;
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${wrapper}\n`);
  chmodSync(join(bin, "git"), 0o755);
  const git = createGitReader({ env: { ...process.env, PATH: `${bin}:${path}` } });
  expect(await git.fetchOriginMain(repo)).toEqual({ ok: true, commit: head });
});

const SETUP = "version: 1\nsetup: [{ id: install, run: install, timeout: 30s }]\n";

function originWithPolicy(root: string, policy: string, config?: string) {
  const repo = join(root, "repo");
  const run = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  run("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  run("clone", "-q", join(root, "origin.git"), repo);
  mkdirSync(join(repo, ".agents"));
  writeFileSync(join(repo, ".agents", "closeout.yaml"), policy);
  if (config !== undefined) writeFileSync(join(repo, ".agents", "paws.yaml"), config);
  run("-C", repo, "add", ".");
  run("-C", repo, "-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "-qm", "policy");
  run("-C", repo, "push", "-q", "origin", "HEAD:main");
  return { repo, head: run("-C", repo, "rev-parse", "HEAD") };
}

async function withGatedGit<T>(root: string, command: string, body: () => Promise<T>) {
  const bin = join(root, "bin");
  const started = join(root, "started");
  const release = join(root, "release");
  mkdirSync(bin);
  const path = process.env.PATH ?? "";
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase " $* " in *" ${command} "*) touch ${started}; while [ ! -f ${release} ]; do sleep 0.01; done;; esac\nPATH="${path}" exec git "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  try {
    const pending = body();
    await waitFor(() => existsSync(started), { what: `git ${command} to start` });
    writeFileSync(release, "");
    return await pending;
  } finally {
    process.env.PATH = path;
  }
}

test("fetchOriginMain keeps the event loop running while it reads the fetched commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-fetch-read-"));
  temps.push(root);
  const { repo, head } = originWithPolicy(root, "items: []\n");
  const fetched = await withGatedGit(root, "rev-parse", () =>
    createGitReader().fetchOriginMain(repo),
  );
  expect(fetched).toEqual({ ok: true, commit: head });
});

test("candidatePolicyDigests keeps the event loop running while it finds the commit that broke the policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-policy-log-"));
  temps.push(root);
  const { repo, head } = originWithPolicy(root, "rules:\n  - id: no-probe\n");
  const digests = await withGatedGit(root, "log", () => candidatePolicyDigests(repo));
  expect(digests).toMatchObject({ ok: false, main: head, commit: head });
});

test("listBlobs and readBlob keep the event loop running while git reads the policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-blob-read-"));
  temps.push(root);
  const policy = 'specVersion: "0.1"\nitems: []\n';
  const { repo, head } = originWithPolicy(root, policy);
  const reader = createGitReader();
  const listed = await withGatedGit(root, "ls-tree", () =>
    reader.listBlobs(repo, head, ".agents/closeout.yaml"),
  );
  expect(listed.ok && listed.blobs.map((blob) => blob.path)).toEqual([".agents/closeout.yaml"]);
  const object = listed.ok ? (listed.blobs[0]?.object ?? "") : "";
  rmSync(join(root, "bin"), { recursive: true });
  rmSync(join(root, "started"));
  rmSync(join(root, "release"));
  const read = await withGatedGit(root, "cat-file", () => reader.readBlob(repo, object));
  expect(read.ok && new TextDecoder().decode(read.bytes)).toBe(policy);
});

test("repositorySkillNames finds the skills of every agent's folder, linked ones too", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-skill-names-"));
  temps.push(root);
  const { repo } = originWithPolicy(root, "items: []\n");
  const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  for (const folder of [".agents/skills/review", ".opencode/skill/ship"]) {
    mkdirSync(join(repo, folder), { recursive: true });
    writeFileSync(join(repo, folder, "SKILL.md"), "Skill");
  }
  mkdirSync(join(repo, ".claude/skills"), { recursive: true });
  symlinkSync("../../.agents/skills/review", join(repo, ".claude/skills/linked"));
  run("add", ".");
  run("-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "-qm", "skills");
  expect([...(await repositorySkillNames(repo, "HEAD"))].sort()).toEqual([
    "linked",
    "review",
    "ship",
  ]);
  await expect(repositorySkillNames(repo, "0".repeat(40))).rejects.toThrow("could not read");
});

test("diskMirrorMain keeps the event loop running while it reads origin/main", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-mirror-main-"));
  temps.push(root);
  const { repo, head } = originWithPolicy(root, 'specVersion: "0.1"\nitems: []\n');
  expect(await withGatedGit(root, "rev-parse", () => diskMirrorMain(repo))).toEqual({
    ok: true,
    commit: head,
  });
});

test("mergeResultPolicyError keeps the event loop running while git builds the merge result", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-merge-result-"));
  temps.push(root);
  const { repo, head: base } = originWithPolicy(root, 'specVersion: "0.1"\nitems: []\n');
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  writeFileSync(join(repo, ".agents", "closeout.yaml"), 'specVersion: "0.1"\nitems:\n  - id: x\n');
  run("-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "-qam", "break the policy");
  const head = run("rev-parse", "HEAD");
  const error = await withGatedGit(root, "merge-tree", () =>
    mergeResultPolicyError(repo, base, head),
  );
  expect(error).toContain(".agents/closeout.yaml");
});

test("mainFixBudget reads the policy at the local origin/main without a fetch", async () => {
  const repo = mkdtempSync(join(tmpdir(), "paws-fix-budget-"));
  temps.push(repo);
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
      .toString()
      .trim();
  run("init", "-q");
  run("remote", "add", "origin", join(repo, "unreachable.git"));
  mkdirSync(join(repo, ".agents"));
  writeFileSync(
    join(repo, ".agents", "closeout.yaml"),
    'specVersion: "0.1"\nretry:\n  scope: task\n  fix_rounds_per_item: 7\nitems: []\n',
  );
  run("add", ".");
  run("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  expect(await mainFixBudget(repo)).toBeNull();
  run("update-ref", "refs/remotes/origin/main", run("rev-parse", "HEAD"));
  expect(await mainFixBudget(repo)).toBe(7);
  expect(await mainNarrowAfterLines(repo)).toBe(800);
});

test("mainNarrowAfterLines reads retry.narrow_after_lines, and 0 turns the size check off", async () => {
  const policy = join(mkdtempSync(join(tmpdir(), "paws-narrow-policy-")), "policy");
  temps.push(policy);
  mkdirSync(join(policy, ".agents"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", policy, ...args], { stdio: "pipe" });
  git("init", "-q");
  const write = (retry: string) => {
    writeFileSync(
      join(policy, ".agents", "closeout.yaml"),
      `specVersion: "0.1"\nretry:\n  scope: task\n${retry}items: []\n`,
    );
    git("add", ".");
    git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  write("  narrow_after_lines: 400\n");
  expect(await mainNarrowAfterLines(policy)).toBe(400);
  write("  narrow_after_lines: 0\n");
  expect(await mainNarrowAfterLines(policy)).toBe(0);
  write("");
  expect(await mainNarrowAfterLines(policy)).toBe(800);
});

test("mainTestChecks leaves out a test check that the changed paths do not trigger", async () => {
  const policy = join(mkdtempSync(join(tmpdir(), "paws-test-ids-")), "policy");
  temps.push(policy);
  mkdirSync(join(policy, ".agents"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", policy, ...args], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(
    join(policy, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: unit",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["bun", "test"]',
      "    timeoutSeconds: 60",
      '    paths: ["**"]',
      '    except: ["**/*.md"]',
      "    select:",
      "      runner: bun",
      "    resources: { cpus: 1.5, memory_gb: 2 }",
      "  - id: suite",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["bun", "test"]',
      "    timeoutSeconds: 60",
      "    resources: { cpus: 4, memory_gb: 10 }",
      "  - id: lint",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["bun", "run", "lint"]',
      "    timeoutSeconds: 60",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      '    exec: ["bun", "test", "e2e"]',
      "    timeoutSeconds: 60",
      "",
    ].join("\n"),
  );
  git("add", ".");
  git("-c", "user.name=Acme", "-c", "user.email=acme@example.com", "commit", "-qm", "policy");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const check = { id: "unit", resources: { cpus: 1.5, memory_gb: 2 } };
  const suite = { id: "suite", resources: { cpus: 4, memory_gb: 10 } };
  const fallback = { id: "test", resources: { cpus: 4, memory_gb: 8 } };
  expect(await mainTestChecks(policy)).toEqual([check, suite, fallback]);
  expect(await mainTestChecks(policy, ["src/a.ts", "README.md"])).toEqual([check, suite, fallback]);
  expect(await mainTestChecks(policy, ["README.md"])).toEqual([suite, fallback]);
  const head = execFileSync("git", ["-C", policy, "rev-parse", "HEAD"]).toString().trim();
  expect(await mainTestChecks(policy, undefined, head)).toEqual([check, suite, fallback]);
  expect(await mainTestChecks(policy, undefined, "0".repeat(40))).toBeNull();
});

test.each([
  ["head", "another head", { head: "0".repeat(40), base: "0".repeat(40) }],
  ["base", "another base", { base: "0".repeat(40) }],
  ["policy", "another policy", { policyDigest: "old-policy" }],
  ["command", "command differed", { command: "old-command" }],
  ["dirty", "worktree was dirty", { rejected: "dirty" }],
  ["setup_missing", "setup evidence was missing", {}],
  ["setup_missing", "setup failed", {}],
  ["other", "result was ineligible", { rejected: "other" }],
  [null, "", {}],
] as const)("Closeout reports turn reuse rejection %s (%s)", async (reason, detail, change) => {
  const root = mkdtempSync(join(tmpdir(), "paws-reuse-rejection-"));
  temps.push(root);
  const { repo, head } = originWithPolicy(
    root,
    'specVersion: "0.1"\nitems: [{ id: lint, kind: command, gate: beforePR, exec: [lint], timeoutSeconds: 30 }]\n',
    reason === "setup_missing" ? SETUP : undefined,
  );
  const commits = { head, base: head };
  const input = {
    repo,
    ...commits,
    gate: "beforePR" as const,
    pawsHome: root,
    candidate: { session: "impl", model: "model", provider: "provider" },
  };
  const pass = {
    id: "lint",
    ...commits,
    policyDigest: (await decision(input)).policy.digest!,
    command: "lint",
    at: 1_700_000_000_000,
    durationMs: 1,
    stdout: "",
    stderr: "",
    truncated: false,
  };
  const journal: string[] = [];
  const rejected: string[] = [];
  const restore = setJournalSink((line) => {
    if (line.startsWith("closeout reuse rejected ")) journal.push(line);
  });
  try {
    const result = await runChecks({
      ...input,
      fromTurn: reason ? [{ ...pass, ...change }] : [{ ...pass, command: "old-command" }, pass],
      onReuseRejected: (check, code) => rejected.push(`${check} ${code}`),
      commandRunner: {
        async runLogged({ argv }) {
          return {
            argv,
            exitCode: detail === "setup failed" ? 1 : 0,
            timedOut: false,
            dirty: false,
            headMoved: false,
            durationMs: 1,
            truncated: false,
            artifacts: [],
          };
        },
      },
    });
    expect(result.decision).toBe(detail === "setup failed" ? "blocked" : "accepted");
    const lint = result.items.find((item) => item.id === "lint");
    if (detail === "setup failed") expect(lint?.message).toBe(detail);
    else expect(lint?.message).toContain(reason ? detail : "passed in the agent's turn");
    expect(rejected).toEqual(reason ? [`lint ${reason}`] : []);
    expect(journal).toEqual(reason ? [`closeout reuse rejected lint ${reason}`] : []);
  } finally {
    restore();
  }
});

test("a change to setup is checked with the setup on main", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-trusted-setup-"));
  temps.push(root);
  const policy =
    'specVersion: "0.1"\nitems: [{ id: lint, kind: command, gate: beforePR, exec: [lint], timeoutSeconds: 30 }]\n';
  const { repo, head: base } = originWithPolicy(root, policy, SETUP);
  const commit = (config: string) => {
    writeFileSync(join(repo, ".agents", "paws.yaml"), config);
    const as = ["-C", repo, "-c", "user.name=A", "-c", "user.email=a@b.c"];
    execFileSync("git", [...as, "commit", "-qam", "setup"]);
    return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim();
  };
  const ran: string[][] = [];
  const check = (head: string) =>
    runChecks({
      repo,
      base,
      head,
      gate: "beforePR",
      pawsHome: root,
      candidate: { session: "impl", model: "model", provider: "provider" },
      commandRunner: {
        async runLogged({ argv }) {
          ran.push(argv);
          return {
            ...{ argv, exitCode: 0, timedOut: false, dirty: false, headMoved: false },
            ...{ durationMs: 1, truncated: false, artifacts: [] },
          };
        },
      },
    });
  const result = await check(commit(SETUP.replace("run: install", "run: skip")));
  expect(result.decision).toBe("accepted");
  expect(ran).toEqual([["sh", "-c", "install"], ["lint"]]);
});

test("a first setup item with the id of a check is refused before it reaches main", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-first-setup-"));
  temps.push(root);
  const policy =
    'specVersion: "0.1"\nitems: [{ id: install, kind: command, gate: beforePR, exec: [lint], timeoutSeconds: 30 }]\n';
  const { repo, head: base } = originWithPolicy(root, policy);
  writeFileSync(join(repo, ".agents", "paws.yaml"), SETUP);
  execFileSync("git", ["-C", repo, "add", "."]);
  const as = ["-C", repo, "-c", "user.name=A", "-c", "user.email=a@b.c"];
  execFileSync("git", [...as, "commit", "-qm", "setup"]);
  expect(await mergeResultPolicyError(repo, base, "HEAD")).toBe(
    ".agents/paws.yaml: /setup/0/id install is already the id of a check",
  );
});

test.each([false, true])("parallel checks keep their own results (cancel: %s)", async (cancel) => {
  const root = mkdtempSync(join(tmpdir(), "paws-parallel-checks-"));
  temps.push(root);
  const parallel = ["lint", "format", "types", "links"];
  const commands = ["serial-first", ...parallel, "sized", "serial-last"];
  const { repo, head } = originWithPolicy(
    root,
    [
      'specVersion: "0.1"',
      "items:",
      ...commands.map((id) =>
        [
          `  - id: ${id}`,
          "    kind: command",
          "    gate: beforePR",
          `    exec: [${id}]`,
          "    timeoutSeconds: 10",
          ...(id.startsWith("serial") ? [] : ["    parallel: true"]),
          ...(id === "sized" ? ["    resources: { cpus: 1, memory_gb: 1 }"] : []),
        ].join("\n"),
      ),
    ].join("\n"),
    SETUP,
  );
  const events: string[] = [];
  const controller = new AbortController();
  const release = new Map(parallel.slice(0, 3).map((id) => [id, Promise.withResolvers<void>()]));
  const run = runChecks({
    repo,
    head,
    base: head,
    gate: "beforePR",
    pawsHome: root,
    signal: controller.signal,
    candidate: { session: "impl", model: "model", provider: "provider" },
    commandRunner: {
      async runLogged({ argv, signal }) {
        const id = argv[0] === "sh" ? argv[2]! : argv[0]!;
        events.push(`start ${id}`);
        const gate = release.get(id);
        const aborted = () => gate?.resolve();
        signal?.addEventListener("abort", aborted, { once: true });
        await gate?.promise;
        signal?.removeEventListener("abort", aborted);
        events.push(`${signal?.aborted ? "cancel" : "end"} ${id}`);
        return {
          argv,
          exitCode: id === "lint" ? 1 : 0,
          timedOut: false,
          dirty: false,
          headMoved: false,
          durationMs: 1_000,
          truncated: false,
          artifacts: [],
        };
      },
    },
  });
  const result = run.catch((error: unknown) => error);
  try {
    await waitFor(() => events.includes("start types"));
    expect(events).toEqual([
      "start install",
      "end install",
      "start serial-first",
      "end serial-first",
      "start lint",
      "start format",
      "start types",
    ]);
    if (cancel) {
      controller.abort(new Error("item cancelled"));
      expect(await result).toBe(controller.signal.reason);
      expect(events.slice(7).sort()).toEqual(["cancel format", "cancel lint", "cancel types"]);
    } else {
      release.get("lint")!.resolve();
      await waitFor(() => events.includes("end lint"));
      release.get("types")!.resolve();
      release.get("format")!.resolve();
      expect((await run).items.map(({ id, state }) => [id, state])).toEqual(
        ["install", ...commands].map((id) => [id, id === "lint" ? "failed" : "passed"]),
      );
      expect(events.slice(7)).toEqual([
        "end lint",
        "end types",
        "end format",
        "start links",
        "end links",
        "start sized",
        "end sized",
        "start serial-last",
        "end serial-last",
      ]);
    }
  } finally {
    for (const gate of release.values()) gate.resolve();
    await result;
  }
});
