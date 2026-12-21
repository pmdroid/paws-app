import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type RunnerCommand, type RunnerStorageCleanupResult } from "../src/runner-protocol";
import { createRunnerStorageCleaner } from "../src/storage-cleanup";
import { NOW } from "./runner-slot-fixture";

const DAY = 86_400_000;
const FINISHED = "01KAAAAAAAAAAAAAAAAAAAAAAA";
const RECENT = "01KBBBBBBBBBBBBBBBBBBBBBBB";
const RUNNING = "01KCCCCCCCCCCCCCCCCCCCCCCC";
const UNKNOWN = "01KDDDDDDDDDDDDDDDDDDDDDDD";
const ABANDONED = "01KEEEEEEEEEEEEEEEEEEEEEEE";
const HEALTH = "01KFFFFFFFFFFFFFFFFFFFFFFF";
let root: string;
const closers: (() => unknown)[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "paws-runner-cleanup-"));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(root, { recursive: true, force: true });
});

function log(path: string, ageDays: number, now: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(8192, 1));
  const seconds = (now - ageDays * DAY) / 1000;
  utimesSync(path, seconds, seconds);
  return path;
}

function runnerHome(now: number) {
  const home = join(root, "runner");
  const runtime = join(home, "runtime", "workers");
  const health = join(home, "health", "workers");
  const files = {
    finished: log(join(runtime, `${FINISHED}.log`), 10, now),
    recent: log(join(runtime, `${RECENT}.log`), 1, now),
    running: log(join(runtime, `${RUNNING}.log`), 10, now),
    unknown: log(join(runtime, `${UNKNOWN}.log`), 10, now),
    abandoned: log(join(runtime, `${ABANDONED}.log`), 40, now),
    health: log(join(health, `${HEALTH}.log`), 10, now),
    misnamed: log(join(runtime, "notes.log"), 40, now),
    outside: log(join(home, "runtime", `${FINISHED}.log`), 40, now),
  };
  const states = new Map([
    [FINISHED, true],
    [RECENT, true],
    [RUNNING, false],
    [HEALTH, true],
  ]);
  const finished = (id: string) => states.get(id);
  const workers = [
    { root: runtime, finished },
    { root: health, finished },
  ];
  return { home, files, workers };
}

function fakeDaemon(post: (result: RunnerStorageCleanupResult) => Promise<unknown>) {
  const commands: RunnerCommand[] = [];
  const acknowledged = new Set<string>();
  return {
    commands,
    acknowledged,
    pendingCommands: () => commands.filter((command) => !acknowledged.has(command.id)),
    acknowledgeCommand: async (id: string) => void acknowledged.add(id),
    postStorageCleanup: post,
  };
}

const cleanupCommand = (id: string, mode: "preview" | "run", items?: string[]): RunnerCommand => ({
  id,
  type: "storage.cleanup",
  runnerId: "runner",
  workspaceId: "workspace",
  issuedAt: 1,
  expiresAt: NOW + DAY,
  cleanupId: mode === "preview" ? "01KP0000000000000000000000" : "01KR0000000000000000000000",
  mode,
  category: "worker_logs",
  olderThanDays: 7,
  ...(items === undefined ? {} : { items }),
});

test("a runner previews old logs of finished executions, deletes only those and answers a retry from its record", async () => {
  const { home, files, workers } = runnerHome(NOW);
  const posted: RunnerStorageCleanupResult[] = [];
  const daemon = fakeDaemon(async (result) => void posted.push(result));
  const cleaner = createRunnerStorageCleaner({
    root: home,
    daemon,
    workers: () => workers,
    now: () => NOW,
  });
  daemon.commands.push(cleanupCommand("preview", "preview"));
  await cleaner.tick();
  const preview = posted[0]!;
  if (preview.mode !== "preview") throw new Error("expected a preview");
  const refs = preview.items.map((item) => item.ref).sort();
  expect(refs).toEqual([`${FINISHED}.log`, `${ABANDONED}.log`, `${HEALTH}.log`]);
  expect(preview.items.every((item) => item.bytes >= 8192)).toBe(true);
  expect(preview.kept).toEqual(
    expect.arrayContaining([
      { reason: "execution is running", count: 1 },
      { reason: "newer than 7 days", count: 1 },
      { reason: "unknown execution, newer than 30 days", count: 1 },
      { reason: "not an execution log name", count: 1 },
    ]),
  );
  expect(daemon.acknowledged.has("preview")).toBe(true);

  daemon.commands.push(
    cleanupCommand("run", "run", [...refs, "../runtime/notes.log", "notes.log", `${RUNNING}.log`]),
  );
  await cleaner.tick();
  const run = posted[1]!;
  if (run.mode !== "run") throw new Error("expected a run");
  expect(run.deleted.map((item) => item.ref).sort()).toEqual(refs);
  expect(run.skipped).toEqual([
    { ref: "../runtime/notes.log", reason: "not an execution log name" },
    { ref: "notes.log", reason: "not an execution log name" },
    { ref: `${RUNNING}.log`, reason: "execution is running" },
  ]);
  expect(run.freedBytes).toBe(run.deleted.reduce((sum, item) => sum + item.bytes, 0));
  for (const kept of [files.recent, files.running, files.unknown, files.misnamed, files.outside])
    expect(existsSync(kept)).toBe(true);
  for (const gone of [files.finished, files.abandoned, files.health])
    expect(existsSync(gone)).toBe(false);

  log(files.finished, 10, NOW);
  daemon.commands.push(cleanupCommand("retry", "run", refs));
  await cleaner.tick();
  expect(posted[2]).toEqual(run);
  expect(existsSync(files.finished)).toBe(true);
});
