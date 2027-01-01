import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { count, eq } from "drizzle-orm";
import {
  consumeWorkspaceBootstrap,
  listRunnerRuntimes,
  type RunnerRuntimeStatus,
  putWorkspaceUser,
  type pgSchema,
} from "../src/db";
import { createRunnerControl, createRunnerHttp } from "../src/runner-control";
import { createRunnerHostSampler, sampleRunnerFilesystems } from "../src/runner-daemon";
import {
  miseVersionFromOutput,
  releaseVersionFromFile,
  releaseVersionFromPath,
} from "../src/runner-protocol";
import { filesystemAlmostFull } from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../src/workspace";
import { json, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const roots: string[] = [];
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-host-"));
  roots.push(root);
  return root;
}

async function fixture() {
  const { db, close } = await tempStore();
  open.push(close);
  let now = 1_800_000_000_000;
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-host", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-host",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal: WorkspacePrincipal = {
    workspaceId: workspace.id,
    userId,
    role: "admin",
    authenticatedAt: now,
    teamIds: [],
  };
  const control = createRunnerControl({
    store: db,
    disconnect() {},
    now: () => now,
    serverVersion: "2.3.4",
  });
  const pending = { name: "Host VM" };
  const { runnerId } = await control.enroll({
    ...pending,
    token: (await control.createEnrollment(principal, pending)).token,
  });
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
  );
  const work = createRunnerWork({
    store: db,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const http = createRunnerWorkHttp(work);
  const browser = createRunnerHttp(control, { latestRunnerVersion: async () => "2.4.0" });
  return {
    db,
    runnerId,
    workspaceId: workspace.id,
    userId,
    fetch: (path: string) => http(new Request(`https://runner.invalid${path}`), runnerId),
    heartbeat: (body: unknown) =>
      http(
        new Request("https://runner.invalid/v1/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        runnerId,
      ),
    list: async () =>
      (await (await browser.browser(
        new Request("https://paws.invalid/api/runners"),
        principal,
        [],
      ))!.json()) as {
        runners: {
          id: string;
          hasRunWork: boolean;
          metrics: unknown;
          os: unknown;
          version: unknown;
          unhealthy?: string | null;
          idle: boolean;
        }[];
        serverVersion: string | null;
        latestRunnerVersion: string | null;
      },
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

const sample = {
  cpuPercent: 37.5,
  cpuCount: 8,
  memoryTotalBytes: 8_000_000_000,
  memoryAvailableBytes: 3_000_000_000,
  load1: 0.5,
  load5: 0.75,
  load15: 1.25,
  diskTotalBytes: 100_000_000_000,
  diskFreeBytes: 40_000_000_000,
  osId: "ubuntu",
  osVersion: "24.04",
  runnerVersion: "1.4.0",
  miseVersion: "2026.10.18",
};

test("a heartbeat stores host metrics and the runner list returns them", async () => {
  const runner = await fixture();
  expect((await runner.heartbeat({ ...sample, capacity: 2 }))!.status).toBe(200);
  const listed = await runner.list();
  expect(listed.serverVersion).toBe("2.3.4");
  expect(listed.latestRunnerVersion).toBe("2.4.0");
  expect(listed.runners).toHaveLength(1);
  expect(listed.runners[0]).toMatchObject({
    id: runner.runnerId,
    metrics: {
      cpuPercent: 37.5,
      cpuCount: 8,
      memoryTotalBytes: 8_000_000_000,
      memoryAvailableBytes: 3_000_000_000,
      load1: 0.5,
      load5: 0.75,
      load15: 1.25,
      diskTotalBytes: 100_000_000_000,
      diskFreeBytes: 40_000_000_000,
      reportedAt: runner.now(),
    },
    os: { id: "ubuntu", version: "24.04" },
    version: "1.4.0",
    idle: true,
  });

  runner.advance(15_000);
  expect((await runner.heartbeat({ ...sample, cpuPercent: 5 }))!.status).toBe(200);
  const updated = (await runner.list()).runners[0]!;
  expect(updated.metrics).toMatchObject({ cpuPercent: 5, reportedAt: runner.now() });
  const versions = () =>
    runner.db.run((q) =>
      q.all(
        q.orm
          .select({
            runnerVersion: q.t.runnerHostStatus.runnerVersion,
            miseVersion: q.t.runnerHostStatus.miseVersion,
          })
          .from(q.t.runnerHostStatus),
      ),
    );
  expect(
    await runner.db.run((q) => q.one(q.orm.select({ count: count() }).from(q.t.runnerHostStatus))),
  ).toEqual({ count: 1 });
  expect(await versions()).toEqual([{ runnerVersion: "1.4.0", miseVersion: "2026.10.18" }]);
  expect((await runner.heartbeat({ runnerVersion: "1.4.0" }))!.status).toBe(200);
  expect(await versions()).toEqual([{ runnerVersion: "1.4.0", miseVersion: null }]);
});

test("a failed health check is kept until a heartbeat reports a passing one", async () => {
  const runner = await fixture();
  const failure = "EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'";
  const unhealthy = async () => (await runner.list()).runners[0]!.unhealthy;
  expect((await runner.heartbeat({ runnerVersion: "1.4.0" }))!.status).toBe(200);
  expect(await unhealthy()).toBeNull();
  expect((await runner.heartbeat({ runnerVersion: "1.4.0", healthFailure: failure }))!.status).toBe(
    200,
  );
  expect(await unhealthy()).toBe(failure);
  expect((await runner.heartbeat({ runnerVersion: "1.4.1" }))!.status).toBe(200);
  expect(await unhealthy()).toBe(failure);
  expect((await runner.heartbeat({ runnerVersion: "1.4.1", healthFailure: null }))!.status).toBe(
    200,
  );
  expect(await unhealthy()).toBeNull();
  expect((await runner.heartbeat({ healthFailure: "x".repeat(501) }))!.status).toBe(403);
});

test("a heartbeat without host fields is still accepted", async () => {
  const runner = await fixture();
  expect((await runner.heartbeat({}))!.status).toBe(200);
  expect((await runner.heartbeat({ capacity: 3 }))!.status).toBe(200);
  expect((await runner.list()).runners[0]).toMatchObject({
    metrics: null,
    os: null,
    version: null,
    idle: true,
  });
});

test("out-of-range heartbeat fields are rejected", async () => {
  const runner = await fixture();
  for (const body of [
    { cpuPercent: 101 },
    { cpuCount: 0 },
    { cpuCount: 2.5 },
    { memoryTotalBytes: -1 },
    { osId: "ubuntu; rm -rf /" },
    { runnerVersion: "1.2" },
    { miseVersion: "2026.10" },
    { miseVersion: "v2026.10.18" },
    { miseVersion: "2026.10.18 linux-x64" },
  ])
    expect((await runner.heartbeat(body))!.status).toBe(403);
  expect((await runner.list()).runners[0]!.metrics).toBeNull();
});

test("a runner with a pending command or open work is not idle", async () => {
  const runner = await fixture();
  await seed(runner.db, (q) =>
    q.orm.insert(q.t.runnerCommand).values({
      id: "probe-1",
      runnerId: runner.runnerId,
      kind: "probe",
      envelope: json(runner.db, {}),
      expiresAt: runner.now() + 60_000,
    }),
  );
  expect((await runner.list()).runners[0]!.idle).toBe(false);
  await seed(runner.db, (q) =>
    q.orm
      .update(q.t.runnerCommand)
      .set({ acknowledgedAt: runner.now() })
      .where(eq(q.t.runnerCommand.id, "probe-1")),
  );
  expect((await runner.list()).runners[0]!.idle).toBe(true);
});

test("the host sampler reads /proc, statfs, os-release and the installed VERSION file", () => {
  const root = temporary();
  const proc = join(root, "proc");
  mkdirSync(proc);
  const stat = (user: number, idle: number) =>
    `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu1 0 0 0 0 0 0 0 0 0 0\nintr 1 2\n`;
  writeFileSync(join(proc, "stat"), stat(100, 900));
  writeFileSync(
    join(proc, "meminfo"),
    "MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    8192000 kB\n",
  );
  writeFileSync(join(proc, "loadavg"), "0.10 0.20 0.30 1/234 5678\n");
  writeFileSync(join(root, "os-release"), 'NAME="Debian GNU/Linux"\nID=debian\nVERSION_ID="12"\n');
  const release = join(root, "opt", "bin");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "paws-runner"), "");
  writeFileSync(join(root, "opt", "VERSION"), "1.4.0\n");
  symlinkSync(join(release, "paws-runner"), join(root, "paws-runner"));

  const sampleHost = createRunnerHostSampler({
    workRoot: root,
    procRoot: proc,
    osRelease: join(root, "os-release"),
    executable: join(root, "paws-runner"),
  });
  const first = sampleHost();
  expect(first.cpuPercent).toBeUndefined();
  expect(first).toMatchObject({
    cpuCount: 2,
    memoryTotalBytes: 16_384_000 * 1024,
    memoryAvailableBytes: 8_192_000 * 1024,
    load1: 0.1,
    load5: 0.2,
    load15: 0.3,
    osId: "debian",
    osVersion: "12",
    runnerVersion: "1.4.0",
  });
  expect(first.diskTotalBytes).toBeGreaterThan(0);
  expect(first.diskFreeBytes).toBeGreaterThanOrEqual(0);

  writeFileSync(join(proc, "stat"), stat(400, 1600));
  expect(sampleHost().cpuPercent).toBe(30);
});

test("the host sampler reports the version of the mise next to the runner binary", async () => {
  const root = temporary();
  const release = join(root, "opt", "bin");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "paws-runner"), "");
  writeFileSync(join(root, "opt", "VERSION"), "1.4.0\n");
  const mise = join(release, "mise");
  writeFileSync(
    mise,
    `#!/bin/sh\n[ "$1" = --version ] && [ "$PWD" = / ] && [ -z "$PAWS_SECRET" ] || exit 3\necho '2026.10.18 linux-x64 (2026-10-23)'\necho 'warning on stderr' >&2\n`,
  );
  chmodSync(mise, 0o755);
  symlinkSync(join(release, "paws-runner"), join(root, "paws-runner"));
  process.env.PAWS_SECRET = "must not reach mise";
  try {
    const sampleHost = createRunnerHostSampler({
      workRoot: root,
      procRoot: join(root, "missing"),
      executable: join(root, "paws-runner"),
    });
    expect(sampleHost().miseVersion).toBeUndefined();
    let reported: string | undefined;
    for (let attempt = 0; attempt < 200 && !reported; attempt += 1) {
      await Bun.sleep(10);
      reported = sampleHost().miseVersion;
    }
    expect(reported).toBe("2026.10.18");
    expect(sampleHost()).toMatchObject({ runnerVersion: "1.4.0", miseVersion: "2026.10.18" });
  } finally {
    delete process.env.PAWS_SECRET;
  }
});

test("a failed mise probe reports nothing and is tried again", async () => {
  const root = temporary();
  const mise = join(root, "mise");
  writeFileSync(mise, "#!/bin/sh\nexit 1\n");
  chmodSync(mise, 0o755);
  const sampleHost = createRunnerHostSampler({
    workRoot: root,
    procRoot: join(root, "missing"),
    executable: join(root, "missing"),
    mise,
  });
  expect(sampleHost().miseVersion).toBeUndefined();
  await Bun.sleep(100);
  expect(sampleHost().miseVersion).toBeUndefined();
  writeFileSync(mise, "#!/bin/sh\necho 2026.1.0 linux-arm64\n");
  let reported: string | undefined;
  for (let attempt = 0; attempt < 200 && !reported; attempt += 1) {
    await Bun.sleep(10);
    reported = sampleHost().miseVersion;
  }
  expect(reported).toBe("2026.1.0");
});

test("mise versions come only from calendar version output", () => {
  expect(miseVersionFromOutput("2026.10.18 linux-x64 (2026-10-23)\n")).toBe("2026.10.18");
  expect(miseVersionFromOutput("2026.1.0")).toBe("2026.1.0");
  expect(miseVersionFromOutput("mise 2026.10.18")).toBeNull();
  expect(miseVersionFromOutput("2026.10")).toBeNull();
  expect(miseVersionFromOutput("")).toBeNull();
});

test("the host sampler omits fields it cannot read", () => {
  const root = temporary();
  const sampleHost = createRunnerHostSampler({
    workRoot: join(root, "missing"),
    procRoot: join(root, "missing"),
    osRelease: join(root, "missing"),
    executable: join(root, "missing"),
  });
  expect(sampleHost()).toEqual({});
});

test("each filesystem the agent writes to is reported once, named by its mount", () => {
  const root = temporary();
  const proc = join(root, "proc");
  const work = join(root, "work");
  mkdirSync(join(proc, "self"), { recursive: true });
  mkdirSync(join(work, "tree"), { recursive: true });
  writeFileSync(
    join(proc, "self", "mountinfo"),
    `22 1 8:1 / / rw - ext4 /dev/sda1 rw\n30 22 0:25 / ${work.replace(/ /g, "\\040")} rw - tmpfs tmpfs rw\n`,
  );
  const filesystems = sampleRunnerFilesystems(
    [work, join(work, "tree"), join(root, "missing"), root],
    proc,
  );
  expect(filesystems.map((filesystem) => filesystem.mount)).toEqual([work, "/"]);
  expect(filesystems[0]!.totalBytes).toBeGreaterThan(0);
});

test("a filesystem is almost full below 5% free bytes or inodes", () => {
  const disk = { mount: "/work", totalBytes: 100 * 1024 ** 3, totalInodes: 1000 };
  const full = (freeGib: number, freeInodes: number) =>
    filesystemAlmostFull({ ...disk, freeBytes: freeGib * 1024 ** 3, freeInodes });
  expect(full(10, 500)).toBeNull();
  expect(full(4.5, 500)).toBe("/work almost full (4.5 GB free)");
  expect(full(10, 40)).toBe("/work almost full (40 inodes free)");
});

test("the runner's release comes only from a VERSION file that holds one release", () => {
  expect(releaseVersionFromFile("1.4.0\n")).toBe("1.4.0");
  expect(releaseVersionFromFile("10.0.2")).toBe("10.0.2");
  expect(releaseVersionFromFile("1.4\n")).toBeNull();
  expect(releaseVersionFromFile("1.4.0\n1.4.1\n")).toBeNull();
  expect(releaseVersionFromFile("")).toBeNull();
});

test("release versions come only from a releases/<semver> path", () => {
  expect(releaseVersionFromPath("/opt/paws/releases/1.4.0/bin/paws")).toBe("1.4.0");
  expect(releaseVersionFromPath("/opt/paws/releases/10.0.2")).toBe("10.0.2");
  expect(releaseVersionFromPath("/home/dev/paws/src/runner-control")).toBeNull();
  expect(releaseVersionFromPath("/opt/paws/releases/1.4/bin")).toBeNull();
});

test("a runner of an earlier release still reports its skills and gets no list back", async () => {
  const runner = await fixture();
  const skills = [{ name: "check", version: "1.0.0", sha256: "a".repeat(64), status: "installed" }];
  const reply = (await runner.heartbeat({ skills }))!;
  expect(reply.status).toBe(200);
  expect(await reply.json()).not.toHaveProperty("skills");
});

test("the host sampler reports processes of the runner user outside the runner's tree", () => {
  const root = temporary();
  const proc = join(root, "proc");
  mkdirSync(proc);
  const entry = (pid: number, name: string, parent: number, cpu: number, started: number) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const fields = ["S", parent, ...Array(9).fill(0), cpu, 0, ...Array(6).fill(0), started];
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (${name}) ${fields.join(" ")} 0 0\n`);
  };
  writeFileSync(join(proc, "uptime"), "1000.00 4000.00\n");
  entry(100, "paws-runner", 1, 500, 10_000);
  entry(101, "bun", 100, 9_000, 50_000);
  entry(102, "codex-sandbox", 101, 100, 60_000);
  entry(200, "bun", 1, 40_000, 20_000);
  entry(201, "bg.sh", 1, 0, 80_000);
  const sampleHost = createRunnerHostSampler({
    workRoot: root,
    procRoot: proc,
    rootPid: 100,
    uid: process.getuid!(),
  });
  expect(sampleHost().strayProcesses).toEqual([
    { pid: 200, name: "bun", ageSeconds: 800, cpuPercent: 50 },
    { pid: 201, name: "bg.sh", ageSeconds: 200, cpuPercent: 0 },
  ]);
  writeFileSync(join(proc, "uptime"), "1010.00 4000.00\n");
  entry(200, "bun", 1, 41_600, 20_000);
  expect(sampleHost().strayProcesses?.[0]).toEqual({
    pid: 200,
    name: "bun",
    ageSeconds: 810,
    cpuPercent: 160,
  });
  const cgroup = (pid: number, path: string) =>
    writeFileSync(join(proc, String(pid), "cgroup"), `0::${path}\n`);
  const manager = "/user.slice/user-990.slice/user@990.service";
  const seen = () => sampleHost().strayProcesses?.map(({ pid }) => pid);
  cgroup(
    200,
    "/system.slice/system-paws\\x2dagent.slice/paws-agent@01K00000000000000000000000.service",
  );
  expect(seen()).toEqual([201]);
  for (const path of [
    "/system.slice/paws-runner.service",
    `/system.slice/docker-${"a".repeat(64)}.scope`,
    `${manager}/init.scope`,
    `${manager}/app.slice/paws-agent-docker.service`,
    `${manager}/session.slice/dbus.service`,
  ]) {
    cgroup(201, path);
    expect(seen()).toEqual([]);
  }
  for (const path of [
    `${manager}/app.slice/left-over.service`,
    "/user.slice/user-990.slice/session-2.scope",
    "/system.slice/paws-agent@not-a-turn.service",
  ]) {
    cgroup(201, path);
    expect(seen()).toEqual([201]);
  }
  const otherUser = createRunnerHostSampler({
    workRoot: root,
    procRoot: proc,
    rootPid: 100,
    uid: process.getuid!() + 1,
  });
  expect(otherUser().strayProcesses).toEqual([]);
});

test("stray processes are stored with the heartbeat and listed with the metrics", async () => {
  const runner = await fixture();
  const strayProcesses = [{ pid: 4242, name: "bun", ageSeconds: 18_000, cpuPercent: 160 }];
  const body = { ...sample, strayProcesses: [{ ...strayProcesses[0], cmdline: "secret" }] };
  expect((await runner.heartbeat(body))!.status).toBe(200);
  expect((await runner.list()).runners[0]!.metrics).toEqual(
    expect.objectContaining({ strayProcesses }),
  );
  expect((await runner.heartbeat(sample))!.status).toBe(200);
  expect((await runner.list()).runners[0]!.metrics).toMatchObject({ strayProcesses: null });
  for (const stray of [
    { ...strayProcesses[0], name: "bun\u0000x" },
    { ...strayProcesses[0], pid: 1 },
  ])
    expect((await runner.heartbeat({ strayProcesses: [stray] }))!.status).toBe(403);
});

test("a heartbeat with runtimes stores them and the runner list returns them", async () => {
  const runner = await fixture();
  const failure = "Paws could not install the runtime python@3.99: mise exited with code 1.";
  expect(
    (
      await runner.heartbeat({
        ...sample,
        runtimes: [
          { tool: "node", version: "22", status: "installed" },
          { tool: "python", version: "3.99", status: "failed", error: failure },
          { tool: "aqua:cli/cli", version: "2.62.0", status: "installed" },
        ],
      })
    )?.status,
  ).toBe(200);
  const at = runner.now();
  const expected: RunnerRuntimeStatus[] = [
    { tool: "aqua:cli/cli", version: "2.62.0", status: "installed", error: null, reportedAt: at },
    { tool: "node", version: "22", status: "installed", error: null, reportedAt: at },
    { tool: "python", version: "3.99", status: "failed", error: failure, reportedAt: at },
  ];
  expect(await listRunnerRuntimes(runner.db, runner.runnerId)).toEqual(expected);
  const list = (await runner.list()) as unknown as { runners: { runtimes: unknown }[] };
  expect(list.runners[0]!.runtimes).toEqual(expected);

  runner.advance(15_000);
  expect((await runner.heartbeat(sample))?.status).toBe(200);
  expect(await listRunnerRuntimes(runner.db, runner.runnerId)).toEqual(expected);

  expect(
    (
      await runner.heartbeat({
        runtimes: [{ tool: "python", version: "3.99", status: "installed" }],
      })
    )?.status,
  ).toBe(200);
  expect(await listRunnerRuntimes(runner.db, runner.runnerId)).toEqual([
    {
      tool: "python",
      version: "3.99",
      status: "installed",
      error: null,
      reportedAt: runner.now(),
    },
  ]);
});

test("a heartbeat with a malformed runtime is refused", async () => {
  const runner = await fixture();
  for (const runtime of [
    { tool: "--force", version: "1.0.0", status: "installed" },
    { tool: "node", version: "../22", status: "installed" },
    { tool: "node", version: "22", status: "pending" },
    { tool: "node", version: "22", status: "failed", error: "x".repeat(501) },
  ])
    expect((await runner.heartbeat({ runtimes: [runtime] }))?.status).toBe(403);
  expect(await listRunnerRuntimes(runner.db, runner.runnerId)).toEqual([]);
});

test("first activation ignores sign-in probes and remembers work after its lease moves", async () => {
  const runner = await fixture();
  const hasRunWork = async () => (await runner.list()).runners[0]!.hasRunWork;
  expect(await hasRunWork()).toBe(false);
  const command = (id: string, kind: pgSchema.RunnerCommandKind) =>
    seed(runner.db, (q) =>
      q.orm.insert(q.t.runnerCommand).values({
        id,
        runnerId: runner.runnerId,
        kind,
        envelope: json(runner.db, {}),
        expiresAt: runner.now(),
        acknowledgedAt: runner.now(),
      }),
    );
  await command("login", "login_check");
  expect(await hasRunWork()).toBe(false);
  await command("review", "review");
  expect(await hasRunWork()).toBe(true);
});
