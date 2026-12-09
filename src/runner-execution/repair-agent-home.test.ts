import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJournalSink } from "../journal";
import { repairRunnerOwnedAgentFiles } from "./repair-agent-home";

const linuxTest = test.skipIf(process.platform !== "linux");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempHome() {
  const root = mkdtempSync(join(tmpdir(), "paws-repair-agent-home-"));
  roots.push(root);
  return root;
}

function file(path: string) {
  writeFileSync(path, "", { mode: 0o600 });
  return path;
}

const mode = (path: string) => statSync(path).mode & 0o7777;

function repair(home: string, runnerUid = process.getuid!()) {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    repairRunnerOwnedAgentFiles(home, runnerUid);
  } finally {
    restore();
  }
  return lines;
}

linuxTest("repairs runner-owned cache modes and preserves private accounts and links", () => {
  const home = tempHome();
  const cache = join(home, ".embedded-postgres-go");
  mkdirSync(cache, { mode: 0o700 });
  const archive = file(join(cache, "postgres.txz"));
  const shared = file(join(cache, "already-shared"));
  chmodSync(shared, 0o660);
  const accounts = join(home, ".paws-accounts");
  mkdirSync(join(accounts, "binding"), { recursive: true, mode: 0o700 });
  const credentials = file(join(accounts, "binding", "auth.json"));
  const outside = tempHome();
  const symlinkTarget = file(join(outside, "symlink-target"));
  const hardlinkTarget = file(join(outside, "hardlink-target"));
  symlinkSync(outside, join(home, "linked-directory"));
  linkSync(hardlinkTarget, join(home, "linked-file"));

  expect(repair(home)).toEqual([]);
  expect(mode(cache)).toBe(0o750);
  expect(mode(archive)).toBe(0o640);
  expect(mode(shared)).toBe(0o660);
  expect(mode(accounts)).toBe(0o700);
  expect(mode(credentials)).toBe(0o600);
  expect(mode(symlinkTarget)).toBe(0o600);
  expect(mode(hardlinkTarget)).toBe(0o600);
  expect(repair(home)).toEqual([]);
});

linuxTest("leaves a file alone when its owner differs from the runner UID", () => {
  const home = tempHome();
  const archive = file(join(home, "postgres.txz"));
  const owner = statSync(archive).uid;
  expect(repair(home, owner + 1)).toEqual([]);
  expect(mode(archive)).toBe(0o600);
});

linuxTest("repairs through depth four and journals skipped descendants once", () => {
  const home = tempHome();
  const depthFour = join(home, "one", "two", "three", "four");
  mkdirSync(depthFour, { recursive: true, mode: 0o700 });
  const deep = file(join(depthFour, "postgres.txz"));
  const reachable = file(join(home, "one", "two", "three", "postgres.txz"));

  expect(repair(home)).toEqual([
    "runner_agent_home_repair_limit entries=5 depth_limit=true entry_limit=false",
  ]);
  expect(mode(depthFour)).toBe(0o750);
  expect(mode(deep)).toBe(0o600);
  expect(mode(reachable)).toBe(0o640);
});

linuxTest("repairs at most 10,000 entries and journals the limit once", () => {
  const home = tempHome();
  for (let index = 0; index < 10_002; index++) file(join(home, String(index)));

  expect(repair(home)).toEqual([
    "runner_agent_home_repair_limit entries=10000 depth_limit=false entry_limit=true",
  ]);
  expect(readdirSync(home).filter((name) => mode(join(home, name)) === 0o600)).toHaveLength(2);
});
