import { journalCaught } from "../journal";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git";
import { decidePermission } from "./permissions";
import { prepareRepositorySnapshot } from "./repository-snapshot";

function tarExtractsNested(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "paws-tar-probe-"));
  try {
    mkdirSync(join(dir, "in", "nested", "keep"), { recursive: true });
    writeFileSync(join(dir, "in", "nested", "keep", "file"), "probe");
    mkdirSync(join(dir, "out"));
    const archive = join(dir, "probe.tar");
    return (
      Bun.spawnSync(["tar", "-cf", archive, "-C", join(dir, "in"), "nested"]).exitCode === 0 &&
      Bun.spawnSync(["tar", "-xf", archive, "-C", join(dir, "out")]).exitCode === 0
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(!tarExtractsNested())(
  "repository snapshots pin tracked source, preserve deliverables and keep host paths guarded",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-source-snapshot-"));
    const source = join(root, "source");
    const workspace = join(root, "task", "artifact");
    const signal = new AbortController().signal;
    try {
      await git(["init", "-b", "main", source]);
      writeFileSync(join(source, "app.txt"), "Original application");
      for (const folder of ["large", "nested/a [b]*!", "nested/keep"]) {
        mkdirSync(join(source, folder), { recursive: true });
        writeFileSync(join(source, folder, "file"), "tracked");
      }
      writeFileSync(join(root, "host-secret"), "PRIVATE");
      await symlink(join(root, "host-secret"), join(source, "escaped"));
      await git(["-C", source, "add", "."]);
      await git([
        "-C",
        source,
        "-c",
        "user.name=Paws Test",
        "-c",
        "user.email=paws@example.com",
        "commit",
        "-m",
        "Seed",
      ]);
      const original = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
      writeFileSync(join(source, "untracked-secret"), "PRIVATE");
      const input = {
        owner: "acme",
        repo: "app",
        remoteUrl: source,
        workspace,
        signal,
        checkoutExclusions: ["large", "nested/a [b]*!"],
      };
      const snapshot = await prepareRepositorySnapshot(input);
      expect(snapshot.commit).toBe(original);
      expect(existsSync(join(snapshot.path, "large"))).toBe(false);
      expect(existsSync(join(snapshot.path, "nested/a [b]*!"))).toBe(false);
      expect(readFileSync(join(snapshot.path, "nested/keep/file"), "utf8")).toBe("tracked");
      await expect(prepareRepositorySnapshot({ ...input, checkoutExclusions: [] })).rejects.toThrow(
        "ownership changed",
      );
      expect(readFileSync(join(snapshot.path, "app.txt"), "utf8")).toBe("Original application");
      expect(existsSync(join(snapshot.path, ".git"))).toBe(false);
      expect(existsSync(join(snapshot.path, "untracked-secret"))).toBe(false);
      expect(
        decidePermission(
          { kind: "read", locations: [{ path: "repository/escaped" }] },
          { worktree: workspace, home: root, pawsRoot: join(root, "paws") },
        ).allow,
      ).toBe(false);
      writeFileSync(join(workspace, "deliverable.txt"), "Keep this output");
      writeFileSync(join(source, "app.txt"), "New source");
      await git([
        "-C",
        source,
        "-c",
        "user.name=Paws Test",
        "-c",
        "user.email=paws@example.com",
        "commit",
        "-am",
        "Change source",
      ]);
      expect(await prepareRepositorySnapshot(input)).toEqual(snapshot);
      expect(readFileSync(join(snapshot.path, "app.txt"), "utf8")).toBe("Original application");
      expect(readFileSync(join(workspace, "deliverable.txt"), "utf8")).toBe("Keep this output");
      await expect(prepareRepositorySnapshot({ ...input, repo: "other" })).rejects.toThrow(
        "ownership changed",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("an already stopped snapshot never creates a workspace or starts Git", async () => {
  const root = await mkdtemp(join(tmpdir(), "paws-source-stop-"));
  const workspace = join(root, "task");
  const controller = new AbortController();
  controller.abort();
  try {
    await expect(
      prepareRepositorySnapshot({
        owner: "acme",
        repo: "app",
        remoteUrl: "missing",
        workspace,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(existsSync(workspace)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping a source Git command joins its shell and running descendant", async () => {
  const root = await mkdtemp(join(tmpdir(), "paws-source-git-stop-"));
  const script = join(root, "wait.js");
  const pidFile = join(root, "pid");
  const controller = new AbortController();
  let pid = 0;
  try {
    writeFileSync(
      script,
      `process.on("SIGTERM", () => {}); const fs=require("node:fs"); fs.writeFileSync(process.argv[2]+".tmp", String(process.pid)); fs.renameSync(process.argv[2]+".tmp", process.argv[2]); setInterval(() => {}, 1000);`,
    );
    const quote = (value: string) => '"' + value.replaceAll('"', '\\"') + '"';
    const pending = git(
      [
        "-c",
        `alias.paws-pause=!${quote(process.execPath)} ${quote(script)}`,
        "paws-pause",
        pidFile,
      ],
      { signal: controller.signal },
    );
    const stopped = pending.catch((error: unknown) => error);
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(5);
    expect(existsSync(pidFile)).toBe(true);
    pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    controller.abort();
    expect(await stopped).toMatchObject({ name: "AbortError" });
    const running = () => {
      try {
        return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && running(); i++) await Bun.sleep(5);
    expect(running()).toBe(false);
  } finally {
    controller.abort();
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (caughtError1) {
        journalCaught(
          caughtError1,
          "repository-snapshot.test.recover.kill",
          null,
          "test fixture cleanup",
        );
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(process.platform !== "linux")(
  "lost source Git ownership reports cleanup failure before returning an aborted operation",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-source-git-lost-"));
    const script = join(root, "wait.js");
    const marker = join(root, "owner.json");
    const controller = new AbortController();
    let pid = 0;
    let cleanupFailed = false;
    writeFileSync(
      script,
      `const fs=require("node:fs"); process.on("SIGTERM", () => {}); let anchor=process.ppid; while(!fs.readFileSync("/proc/"+anchor+"/cmdline", "utf8").includes("process-anchor.ts")) { const stat=fs.readFileSync("/proc/"+anchor+"/stat", "utf8"); anchor=Number(stat.slice(stat.lastIndexOf(")")+2).split(" ")[1]); } fs.writeFileSync(process.argv[2]+".tmp", JSON.stringify({ pid:process.pid, anchor })); fs.renameSync(process.argv[2]+".tmp", process.argv[2]); setInterval(() => {}, 1000);`,
    );
    const quote = (value: string) => '"' + value.replaceAll('"', '\\"') + '"';
    const pending = git(
      ["-c", `alias.paws-pause=!${quote(process.execPath)} ${quote(script)}`, "paws-pause", marker],
      {
        signal: controller.signal,
        onCleanupFailure() {
          cleanupFailed = true;
        },
      },
    ).catch((error: unknown) => error);
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(5);
      expect(existsSync(marker)).toBe(true);
      const owner = JSON.parse(readFileSync(marker, "utf8")) as { pid: number; anchor: number };
      pid = owner.pid;
      expect(owner.anchor).toBeGreaterThan(0);
      process.kill(owner.anchor, "SIGKILL");
      controller.abort();
      expect(await pending).toMatchObject({ message: "Git process cleanup could not be verified" });
      expect(cleanupFailed).toBe(true);
    } finally {
      controller.abort();
      await pending;
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (caughtError2) {
          journalCaught(
            caughtError2,
            "repository-snapshot.test.recover.kill",
            null,
            "test fixture cleanup",
          );
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

test("remote task snapshots pin a historical commit under a clean Git environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "paws-pinned-task-"));
  const source = join(root, "source");
  const workspace = join(root, "task");
  try {
    await git(["init", "-b", "main", source]);
    writeFileSync(join(source, "source.txt"), "authorized source");
    await git(["-C", source, "add", "."]);
    await git([
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Authorized",
    ]);
    const commit = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
    writeFileSync(join(source, "source.txt"), "newer source");
    await git([
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-am",
      "Newer",
    ]);
    const input = {
      owner: "fixture",
      repo: "repository",
      remoteUrl: source,
      workspace,
      commit,
      signal: new AbortController().signal,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      maxArchiveBytes: 536_870_912,
    };
    const snapshot = await prepareRepositorySnapshot(input);
    expect(snapshot.commit).toBe(commit);
    expect(readFileSync(join(snapshot.path, "source.txt"), "utf8")).toBe("authorized source");
    expect(existsSync(join(snapshot.path, ".git"))).toBe(false);
    await expect(prepareRepositorySnapshot({ ...input, commit: "a".repeat(40) })).rejects.toThrow(
      "ownership changed",
    );
    await expect(
      prepareRepositorySnapshot({ ...input, workspace: join(root, "bounded"), maxArchiveBytes: 1 }),
    ).rejects.toThrow("archive exceeds");
    expect(existsSync(join(root, "bounded", "repository"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const RUNNER_FILTERS = new Set(["NoNewPrivileges", "RestrictSUIDSGID", "LockPersonality"]);
const runnerFilters = readFileSync(
  join(import.meta.dir, "../../deploy/linux/paws-runner.service"),
  "utf8",
)
  .split("\n")
  .filter((line) => RUNNER_FILTERS.has(line.split("=")[0]!));

function underRunnerFilters(command: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync(
    [
      "/usr/bin/systemd-run",
      ...["--user", "--quiet", "--pipe", "--wait", "--collect", "--service-type=exec"],
      ...runnerFilters.flatMap((property) => ["-p", property]),
      ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
      "--",
      ...command,
    ],
    { env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` } },
  );
}

const userUnitsStart =
  process.platform === "linux" &&
  existsSync("/usr/bin/systemd-run") &&
  underRunnerFilters(["/bin/true"]).exitCode === 0;

test.skipIf(!userUnitsStart)(
  "snapshots extract nested source under the runner service's system call filters",
  async () => {
    expect(runnerFilters).toContain("RestrictSUIDSGID=yes");
    const root = await mkdtemp(join(homedir(), ".paws-snapshot-filter-"));
    try {
      const source = join(root, "source");
      mkdirSync(join(source, ".github", "deep"), { recursive: true });
      writeFileSync(join(source, ".github", "CODEOWNERS"), "* @owner");
      writeFileSync(join(source, ".github", "deep", "file"), "nested");
      await git(["init", "-q", "-b", "main", source]);
      await git(["-C", source, "add", "."]);
      const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
      await git(["-C", source, ...identity, "commit", "-qm", "Seed"]);
      const archive = join(root, "source.tar");
      await git(["-C", source, "archive", "--format=tar", `--output=${archive}`, "HEAD"]);
      mkdirSync(join(root, "tar"));
      const tar = underRunnerFilters(["/usr/bin/tar", "-xf", archive, "-C", join(root, "tar")]);
      if (tar.exitCode !== 0)
        expect(tar.stderr.toString()).toContain("Cannot open: Function not implemented");
      const script = join(root, "snapshot.ts");
      writeFileSync(
        script,
        `import { prepareRepositorySnapshot } from ${JSON.stringify(join(import.meta.dir, "repository-snapshot.ts"))};
const [remoteUrl, workspace, home] = process.argv.slice(2);
const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const snapshot = await prepareRepositorySnapshot({ owner: "acme", repo: "app", remoteUrl, workspace, env, maxArchiveBytes: 1_000_000, signal: new AbortController().signal });
console.log(snapshot.path);`,
      );
      const run = underRunnerFilters(
        [process.execPath, "--no-env-file", script, source, join(root, "task"), root],
        { HOME: root },
      );
      expect(run.exitCode === 0 ? "" : run.stderr.toString()).toBe("");
      const path = run.stdout.toString().trim();
      expect(readFileSync(join(path, ".github", "CODEOWNERS"), "utf8")).toBe("* @owner");
      expect(readFileSync(join(path, ".github", "deep", "file"), "utf8")).toBe("nested");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
