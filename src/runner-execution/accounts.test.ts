import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeExecutions,
  confirmRunnerAccountHold,
  holdRunnerAccountHome,
  markRunnerAccountSignedIn,
  openRunnerAccountHome,
  prepareRunnerWorkRoot,
  publishRunnerAccountHome,
  releaseRunnerAccountHome,
  runnerAccountBindings,
  runnerAccountHome,
  runnerAgentCredentials,
  returnRunnerAgentCredentials,
  runnerSignInsLeft,
  writeReturnedCredentials,
  shareAgentConfigFolders,
  shareRunnerAgentState,
  shareRunnerWorkRoot,
} from "./accounts";
import { ProviderCapabilitySchema } from "../runner-protocol";
import { setJournalSink } from "../journal";
import { executionScope, executionTag, startTime } from "./processes";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agentHome() {
  const root = mkdtempSync(join(tmpdir(), "paws-account-homes-"));
  roots.push(root);
  return root;
}

const a = { accountId: "01JACCOUNTA000000000000000", bindingId: "01JBINDINGA000000000000000" };
const b = { accountId: "01JACCOUNTB000000000000000", bindingId: "01JBINDINGB000000000000000" };
const execution = "01J00000000000000000000001";
const other = "01J00000000000000000000002";

const live = () => ({ pid: process.pid, born: startTime(process.pid)! });
const dead = { pid: 2147483646, born: "1" };

function hold(home: string, id: string, root: string, worker: { pid: number; born: string }) {
  const scope = executionScope(root);
  holdRunnerAccountHome(home, id, { scope });
  confirmRunnerAccountHold(home, id, { scope, ...worker });
}

test("clearing a leased sign-in preserves its sealed return and another account", () => {
  const root = agentHome();
  const store = runnerAgentCredentials(root);
  const path = ".claude/.credentials.json";
  const file = (refreshToken: string | null) => {
    const claudeAiOauth = { accessToken: "fixture", refreshToken, expiresAt: Date.now() + 60000 };
    return { path, data: Buffer.from(JSON.stringify({ claudeAiOauth })).toString("base64") };
  };
  store.write(a, "claude", [file(null)]);
  store.write(b, "claude", [file("fixture-rotation")]);
  expect(store.leased!(a, "claude")).toBe(true);
  expect(store.leased!(b, "claude")).toBe(false);
  const home = runnerAccountHome(root, a);
  writeReturnedCredentials(home, execution, "sealed-fixture");
  store.clearSignIn!(a, "claude");
  expect(store.leased!(a, "claude")).toBe(false);
  expect(() => readFileSync(join(home, path))).toThrow();
  expect(store.readReturned!(a, execution)?.toString()).toBe("sealed-fixture");
  expect(readFileSync(join(runnerAccountHome(root, b), path)).length).toBeGreaterThan(0);
  symlinkSync(join(runnerAccountHome(root, b), path), join(home, path));
  expect(() => store.leased!(a, "claude")).toThrow();
  store.remove(a, "claude");
  expect(store.readReturned!(a, execution)).toBeNull();
  expect(readFileSync(join(runnerAccountHome(root, b), path)).length).toBeGreaterThan(0);
});

test("a command without an account opens no home", () => {
  const root = agentHome();
  expect(() => openRunnerAccountHome(root, undefined as unknown as typeof a, "claude")).toThrow();
  expect(runnerAccountBindings(root)).toEqual([]);
});

test("two bindings get separate group-shared homes, held only after a published sign-in", () => {
  const root = agentHome();
  expect(() => openRunnerAccountHome(root, a, "codex")).toThrow(/not signed in/);
  const homeA = openRunnerAccountHome(root, a, "codex", { signIn: true });
  const homeB = openRunnerAccountHome(root, b, "codex", { signIn: true });
  expect(homeA).toBe(join(root, ".paws-accounts", a.bindingId));
  expect(homeB).not.toBe(homeA);
  for (const folder of [".", ".claude", ".codex/sessions", ".grok", ".local/share", ".config"])
    expect(statSync(join(homeA, folder)).mode & 0o777).toBe(0o770);
  expect(runnerAccountBindings(root)).toEqual([]);
  expect(() => openRunnerAccountHome(root, a, "codex")).toThrow(/not signed in/);

  markRunnerAccountSignedIn(homeA, a, "codex");
  expect(runnerAccountBindings(root)).toEqual([{ bindingId: a.bindingId, agent: "codex" }]);
  expect(openRunnerAccountHome(root, a, "codex")).toBe(homeA);
  markRunnerAccountSignedIn(homeB, b, "codex");
  expect(runnerAccountBindings(root).map((binding) => binding.bindingId)).toEqual([
    a.bindingId,
    b.bindingId,
  ]);
});

test("a binding never runs as another account or agent", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  markRunnerAccountSignedIn(home, a, "claude");
  expect(() =>
    openRunnerAccountHome(root, { ...a, accountId: b.accountId }, "claude", { signIn: true }),
  ).toThrow(/another account/);
  expect(() => openRunnerAccountHome(root, a, "codex")).toThrow(/another account/);
  expect(() => markRunnerAccountSignedIn(home, { ...a, accountId: b.accountId }, "claude")).toThrow(
    /another account/,
  );
});

test("generated paths reject traversal, symlinks and foreign permissions", () => {
  const root = agentHome();
  expect(() =>
    openRunnerAccountHome(root, { ...a, bindingId: "../escape" }, "claude", { signIn: true }),
  ).toThrow();

  const elsewhere = agentHome();
  symlinkSync(elsewhere, join(root, ".paws-accounts"));
  expect(() => openRunnerAccountHome(root, a, "claude", { signIn: true })).toThrow(
    /not a private directory/,
  );
  expect(readdirSync(elsewhere)).toEqual([]);
  rmSync(join(root, ".paws-accounts"));

  mkdirSync(join(root, ".paws-accounts"), { mode: 0o755 });
  chmodSync(join(root, ".paws-accounts"), 0o755);
  expect(() => openRunnerAccountHome(root, b, "claude", { signIn: true })).toThrow(
    /open to other users/,
  );
  chmodSync(join(root, ".paws-accounts"), 0o700);
  const victim = openRunnerAccountHome(root, b, "claude", { signIn: true });
  symlinkSync(victim, join(root, ".paws-accounts", a.bindingId));
  expect(() => openRunnerAccountHome(root, a, "claude", { signIn: true })).toThrow(
    /not a private directory/,
  );
  expect(statSync(join(root, ".paws-accounts")).mode & 0o777).toBe(0o770);

  const loose = openRunnerAccountHome(
    root,
    { ...b, bindingId: "01JLOOSE000000000000000000" },
    "grok",
    {
      signIn: true,
    },
  );
  chmodSync(join(loose, ".grok"), 0o755);
  const reopen = () =>
    openRunnerAccountHome(root, { ...b, bindingId: "01JLOOSE000000000000000000" }, "grok", {
      signIn: true,
    });
  expect(reopen).toThrow(/open to other users/);
  chmodSync(join(loose, ".grok"), 0o700);
  reopen();
  expect(statSync(join(loose, ".grok")).mode & 0o777).toBe(0o770);
});

test("a sign-in waits for live work on its binding and keeps new work out while it publishes", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  hold(home, other, root, live());
  expect(activeExecutions(home)).toEqual([other]);
  let published = 0;
  expect(() => publishRunnerAccountHome(home, execution, () => published++)).toThrow(
    /still running/,
  );
  expect(published).toBe(0);

  releaseRunnerAccountHome(home, other);
  publishRunnerAccountHome(home, execution, () => {
    published++;
    expect(() => hold(home, other, root, live())).toThrow(/signing in/);
  });
  expect(published).toBe(1);
  expect(activeExecutions(home)).toEqual([]);
  hold(home, other, root, live());
  expect(activeExecutions(home)).toEqual([other]);
});

test("holds and publish locks left by a crashed process are stale", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  hold(home, other, root, dead);
  writeFileSync(join(home, ".paws-publishing"), JSON.stringify({ pid: 2147483646, born: "1" }));
  expect(activeExecutions(home)).toEqual([]);
  let published = 0;
  publishRunnerAccountHome(home, execution, () => published++);
  expect(published).toBe(1);
  expect(readdirSync(join(home, ".paws-active"))).toEqual([]);
});

test("an admission whose worker has not started keeps its hold for the admission window", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  holdRunnerAccountHome(home, other, { scope: executionScope(root) });
  expect(activeExecutions(home)).toEqual([other]);
  expect(() => publishRunnerAccountHome(home, execution, () => {})).toThrow(/still running/);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(home, ".paws-active", other), old, old);
  expect(activeExecutions(home)).toEqual([]);
});

test("a hold stays while the execution's processes outlive its worker", async () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  const scope = executionScope(root);
  const survivor = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')"], {
    env: { ...process.env, ...executionTag(scope, other) },
    stdio: "pipe",
  });
  const exited = once(survivor, "exit");
  try {
    // Why: A PID can exist before the child has loaded its execution tag.
    await Promise.race([once(survivor.stdout, "data"), exited]);
    holdRunnerAccountHome(home, other, { scope });
    confirmRunnerAccountHold(home, other, { scope, ...dead });
    expect(activeExecutions(home)).toEqual([other]);
    expect(() => publishRunnerAccountHome(home, execution, () => {})).toThrow(/still running/);
  } finally {
    survivor.kill("SIGKILL");
    await exited;
  }
  expect(activeExecutions(home)).toEqual([]);
});

test("a binding's manifest, holds and sign-in lock are readable by the agent group", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  markRunnerAccountSignedIn(home, a, "claude");
  const manifest = statSync(join(home, "account.json"));
  expect([manifest.mode & 0o777, manifest.gid]).toEqual([0o640, process.getgid!()]);
  hold(home, execution, root, live());
  expect(statSync(join(home, ".paws-active", execution)).mode & 0o777).toBe(0o640);
  releaseRunnerAccountHome(home, execution);
  let lock = 0;
  publishRunnerAccountHome(home, execution, () => {
    lock = statSync(join(home, ".paws-publishing")).mode & 0o777;
  });
  expect(lock).toBe(0o640);
});

test("a manifest written 0600 before agents ran as paws-agent is shared on the next open", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  writeFileSync(join(home, "account.json"), `${JSON.stringify({ ...a, agent: "claude" })}\n`);
  chmodSync(join(home, "account.json"), 0o600);
  expect(openRunnerAccountHome(root, a, "claude")).toBe(home);
  expect(statSync(join(home, "account.json")).mode & 0o777).toBe(0o640);
  chmodSync(join(home, "account.json"), 0o660);
  expect(() => openRunnerAccountHome(root, a, "claude")).toThrow(/manifest is unsafe/);
});

test("agent state written by the runner is shared with the agent group before paws-agent runs", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  mkdirSync(join(root, ".codex/sessions/2026"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, ".codex"), 0o700);
  chmodSync(join(root, ".codex/sessions"), 0o700);
  chmodSync(join(root, ".codex/sessions/2026"), 0o700);
  writeFileSync(join(root, ".codex/auth.json"), "{}", { mode: 0o600 });
  chmodSync(join(root, ".codex/auth.json"), 0o600);
  writeFileSync(join(root, ".codex/sessions/2026/rollout.jsonl"), "", { mode: 0o600 });
  chmodSync(join(root, ".codex/sessions/2026/rollout.jsonl"), 0o600);
  const outside = join(agentHome(), "elsewhere");
  writeFileSync(outside, "", { mode: 0o600 });
  chmodSync(outside, 0o600);
  symlinkSync(outside, join(root, ".codex/link"));
  mkdirSync(join(root, ".local/share/opencode"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, ".local"), 0o700);
  for (const folder of [".cache/mise/downloads", "work/run", ".paws-accounts/binding"])
    mkdirSync(join(root, folder), { recursive: true, mode: 0o700 });
  for (const folder of [".cache", ".cache/mise", ".cache/mise/downloads", "work", "work/run"])
    chmodSync(join(root, folder), 0o700);
  chmodSync(join(root, ".paws-accounts/binding"), 0o700);
  shareRunnerAgentState(root, owners);
  const mode = (path: string) => statSync(join(root, path)).mode & 0o7777;
  expect(mode(".local")).toBe(0o2770);
  expect([mode(".cache"), mode(".cache/mise"), mode(".cache/mise/downloads")]).toEqual([
    0o770, 0o700, 0o700,
  ]);
  expect([mode("work"), mode("work/run"), mode(".paws-accounts/binding")]).toEqual([
    0o700, 0o700, 0o700,
  ]);
  expect(mode(".codex")).toBe(0o2770);
  expect(mode(".codex/sessions/2026")).toBe(0o770);
  expect(mode(".codex/auth.json")).toBe(0o660);
  expect(mode(".codex/sessions/2026/rollout.jsonl")).toBe(0o660);
  expect(statSync(outside).mode & 0o777).toBe(0o600);
  shareRunnerAgentState(root, owners);
  expect(mode(".codex/auth.json")).toBe(0o660);
});

test("sharing agent state leaves tool caches unwalked, however many files they hold", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  for (const folder of [".cache/golangci-lint", ".bun/install", ".local/share/mise/installs"])
    mkdirSync(join(root, folder), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 1_200; i++) writeFileSync(join(root, ".cache/golangci-lint", `${i}`), "");
  for (const path of [".cache/golangci-lint", ".bun/install", ".local/share/mise/installs"])
    chmodSync(join(root, path), 0o700);
  mkdirSync(join(root, ".codex"), { mode: 0o700 });
  writeFileSync(join(root, ".codex/auth.json"), "{}", { mode: 0o600 });
  chmodSync(join(root, ".codex/auth.json"), 0o600);
  try {
    shareRunnerAgentState(root, owners, 1_000);
  } finally {
    restore();
  }
  const mode = (path: string) => statSync(join(root, path)).mode & 0o777;
  expect(mode(".codex/auth.json")).toBe(0o660);
  expect([
    mode(".cache/golangci-lint"),
    mode(".bun/install"),
    mode(".local/share/mise/installs"),
  ]).toEqual([0o700, 0o700, 0o700]);
  expect(lines).toEqual([]);
});

test("agent state past the cap is journaled and does not fail the run", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  const lines: string[] = [];
  mkdirSync(join(root, ".claude"), { mode: 0o700 });
  writeFileSync(join(root, ".claude/.credentials.json"), "{}", { mode: 0o600 });
  chmodSync(join(root, ".claude/.credentials.json"), 0o600);
  mkdirSync(join(root, ".claude/projects"), { recursive: true });
  for (let i = 0; i < 20; i++) writeFileSync(join(root, ".claude/projects", `${i}`), "");
  mkdirSync(join(root, ".codex"), { mode: 0o700 });
  writeFileSync(join(root, ".codex/auth.json"), "{}", { mode: 0o600 });
  chmodSync(join(root, ".codex/auth.json"), 0o600);
  const restore = setJournalSink((line) => lines.push(line));
  try {
    expect(() => shareRunnerAgentState(root, owners, 10)).not.toThrow();
  } finally {
    restore();
  }
  expect(statSync(join(root, ".claude/.credentials.json")).mode & 0o777).toBe(0o660);
  expect(statSync(join(root, ".codex/auth.json")).mode & 0o777).toBe(0o660);
  expect(lines).toEqual([
    `runner agent state not fully shared folder=${join(root, ".claude")} limit=10`,
  ]);
});

test("OpenCode credentials are shared even when .local/share passes the cap", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  mkdirSync(join(root, ".local/share/opencode"), { recursive: true });
  writeFileSync(join(root, ".local/share/opencode/auth.json"), "{}", { mode: 0o600 });
  chmodSync(join(root, ".local/share/opencode/auth.json"), 0o600);
  for (const tool of ["aaa", "zzz"]) {
    mkdirSync(join(root, ".local/share", tool));
    for (let i = 0; i < 20; i++) writeFileSync(join(root, ".local/share", tool, `${i}`), "");
  }
  const restore = setJournalSink(() => {});
  try {
    shareRunnerAgentState(root, owners, 10);
  } finally {
    restore();
  }
  expect(statSync(join(root, ".local/share/opencode/auth.json")).mode & 0o777).toBe(0o660);
});

test("a .local that links elsewhere is not followed into its state folders", () => {
  const root = agentHome();
  const outside = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  mkdirSync(join(outside, "share"));
  writeFileSync(join(outside, "share/secret"), "", { mode: 0o600 });
  chmodSync(join(outside, "share/secret"), 0o600);
  symlinkSync(outside, join(root, ".local"));
  shareRunnerAgentState(root, owners);
  expect(statSync(join(outside, "share/secret")).mode & 0o777).toBe(0o600);
});

test("sharing an account home keeps its binding, holds and sign-in lock at 0640", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  markRunnerAccountSignedIn(home, a, "claude");
  hold(home, execution, root, live());
  writeFileSync(join(home, ".paws-publishing"), "{}", { mode: 0o640 });
  chmodSync(join(home, ".paws-publishing"), 0o640);
  shareRunnerAgentState(home, owners);
  const mode = (path: string) => statSync(join(home, path)).mode & 0o777;
  expect([
    mode("account.json"),
    mode(`.paws-active/${execution}`),
    mode(".paws-publishing"),
  ]).toEqual([0o640, 0o640, 0o640]);
  expect(openRunnerAccountHome(root, a, "claude")).toBe(home);
});

test("a hold names its worker itself, so no reader follows a path into runner-private state", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  const runnerPrivate = join(root, "private.pid");
  writeFileSync(runnerPrivate, `${process.pid} ${startTime(process.pid)}\n`);
  chmodSync(runnerPrivate, 0o000);
  hold(home, execution, root, live());
  const legacy = join(home, ".paws-active", other);
  writeFileSync(legacy, JSON.stringify({ receipt: runnerPrivate, scope: executionScope(root) }));
  expect(activeExecutions(home, execution)).toEqual([other]);
  const old = new Date(Date.now() - 120_000);
  utimesSync(legacy, old, old);
  let published = 0;
  publishRunnerAccountHome(home, execution, () => published++);
  expect(published).toBe(1);
  expect(readFileSync(join(home, ".paws-active", execution), "utf8")).not.toContain("receipt");
});

test("sharing agent state skips folders the runner cannot list", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  mkdirSync(join(root, ".codex/sessions/private"), { recursive: true });
  writeFileSync(join(root, ".codex/auth.json"), "{}");
  chmodSync(join(root, ".codex/auth.json"), 0o600);
  chmodSync(join(root, ".codex/sessions/private"), 0o000);
  try {
    shareRunnerAgentState(root, owners);
  } finally {
    chmodSync(join(root, ".codex/sessions/private"), 0o700);
  }
  expect(statSync(join(root, ".codex/auth.json")).mode & 0o777).toBe(0o660);
});

test("a work root the runner made 0700 is shared with the agent group before paws-agent runs", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  const work = join(root, "work");
  const mode = (path: string) => statSync(join(work, path)).mode & 0o777;
  for (const path of ["", ".paws/runs", "resumed/src", "restarted/src", "other"])
    mkdirSync(join(work, path), { recursive: true, mode: 0o700 });
  for (const path of ["", ".paws", ".paws/runs", "resumed", "resumed/src", "other"])
    chmodSync(join(work, path), 0o700);
  writeFileSync(join(work, "resumed/src/a.ts"), "", { mode: 0o600 });
  chmodSync(join(work, "resumed/src/a.ts"), 0o600);
  prepareRunnerWorkRoot(work, owners);
  expect([mode(""), mode(".paws/runs")]).toEqual([0o770, 0o770]);
  expect([mode("resumed/src"), mode("resumed/src/a.ts"), mode("other")]).toEqual([
    0o700, 0o600, 0o700,
  ]);
  prepareRunnerWorkRoot(work, owners, { name: "restarted" });
  expect(readdirSync(work).sort()).toEqual([".paws", "other", "resumed"]);
  const fresh = join(root, "fresh");
  prepareRunnerWorkRoot(fresh, owners);
  expect(statSync(fresh).isDirectory()).toBe(true);
});

test("preparing a work root shares .paws/runs without visiting the run folders in it", () => {
  const work = join(agentHome(), "work");
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  const runs = join(work, ".paws", "runs");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  chmodSync(runs, 0o700);
  for (let index = 0; index < 1_500; index++) {
    const run = join(runs, String(index));
    mkdirSync(run, { mode: 0o700 });
    for (let file = 0; file < 99; file++) writeFileSync(join(run, String(file)), "");
  }
  chmodSync(join(runs, "0"), 0o700);
  prepareRunnerWorkRoot(work, owners);
  expect(statSync(runs).mode & 0o777).toBe(0o770);
  expect(statSync(join(runs, "0")).mode & 0o777).toBe(0o700);
});

function permitted(attempt: (probe: string) => void): boolean {
  const probe = mkdtempSync(join(tmpdir(), "paws-work-root-probe-"));
  try {
    attempt(probe);
    return true;
  } catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const sharedGroup =
  process.getgroups!().find((group) => group !== process.getgid!()) ?? process.getgid!();
const anotherUser = 1;
const unprivileged = 65534;
const groupChangeAllowed = permitted((probe) => {
  chownSync(probe, -1, sharedGroup);
  chmodSync(probe, 0o770);
});
const anotherOwnerAllowed =
  process.geteuid!() === 0 &&
  permitted((probe) => {
    chownSync(probe, anotherUser, anotherUser);
    process.seteuid!(unprivileged);
    process.seteuid!(0);
  });

test.skipIf(!groupChangeAllowed)(
  "a work root the worker creates first is shared, and the runner can prepare it later",
  () => {
    const work = join(agentHome(), "work");
    const owners = { runnerUid: process.getuid!(), agentGid: sharedGroup };
    const umask = process.umask(0o077);
    try {
      shareRunnerWorkRoot(work, owners);
    } finally {
      process.umask(umask);
    }
    expect(statSync(work).mode & 0o7777).toBe(0o770);
    expect(statSync(work).gid).toBe(sharedGroup);
    mkdirSync(join(work, ".paws"));
    chmodSync(join(work, ".paws"), 0o700);
    prepareRunnerWorkRoot(work, owners);
    expect(statSync(join(work, ".paws")).mode & 0o777).toBe(0o770);
    expect(statSync(join(work, ".paws")).gid).toBe(sharedGroup);
  },
);

test.skipIf(!groupChangeAllowed || sharedGroup === process.getgid!())(
  "a new account home made in the runner's own group is moved to the agent group and stores the sign-in",
  () => {
    const root = agentHome();
    chownSync(root, -1, sharedGroup);
    chmodSync(root, 0o770);
    const owners = { runnerUid: process.getuid!(), agentGid: sharedGroup };
    const data = Buffer.from('{"claudeAiOauth":{}}').toString("base64");
    runnerAgentCredentials(root, owners).write(a, "claude", [
      { path: ".claude/.credentials.json", data },
    ]);
    const home = runnerAccountHome(root, a);
    expect(statSync(join(root, ".paws-accounts")).gid).toBe(sharedGroup);
    expect(statSync(home).gid).toBe(sharedGroup);
    expect(statSync(home).mode & 0o7777).toBe(0o770);
    expect(readFileSync(join(home, ".claude/.credentials.json"), "base64")).toBe(data);

    const stale = runnerAccountHome(root, b);
    mkdirSync(stale);
    chownSync(stale, -1, process.getgid!());
    chmodSync(stale, 0o770);
    openRunnerAccountHome(root, b, "claude", { signIn: true, owners });
    expect(statSync(stale).gid).toBe(sharedGroup);
    expect(statSync(stale).mode & 0o7777).toBe(0o770);
  },
);

function expectNamedWorkRootError(work: string, uid: number, mode: string, agentGid: number) {
  const owners = { runnerUid: process.getuid!(), agentGid };
  expect(() => prepareRunnerWorkRoot(work, owners)).toThrow(
    new RegExp(
      `${work}.*owner uid ${uid},.*mode ${mode}.*chown paws-runner:${agentGid} ${work}.*chmod 0770 ${work}`,
    ),
  );
}

test.skipIf(!anotherOwnerAllowed)(
  "a 0700 work root owned by another user fails the run with its path, owner and mode",
  () => {
    const root = agentHome();
    chmodSync(root, 0o755);
    const work = join(root, "work");
    mkdirSync(work);
    chownSync(work, anotherUser, anotherUser);
    chmodSync(work, 0o700);
    process.seteuid!(unprivileged);
    try {
      expectNamedWorkRootError(work, anotherUser, "0700", process.getgid!());
    } finally {
      process.seteuid!(0);
    }
  },
);

test.skipIf(process.geteuid!() === 0)("a work root the runner cannot list is not skipped", () => {
  const work = join(agentHome(), "work");
  mkdirSync(work);
  chmodSync(work, 0o000);
  try {
    expectNamedWorkRootError(work, process.getuid!(), "0000", process.getgid!());
  } finally {
    chmodSync(work, 0o700);
  }
});

const folderOwnerChangeAllowed =
  process.geteuid!() === 0 &&
  permitted((probe) => {
    chownSync(probe, anotherUser, process.getgid!());
    chownSync(probe, anotherUser + 1, process.getgid!());
  });

function claudeFolderOwnedBy(uid: number) {
  const root = agentHome();
  const owners = {
    runnerUid: process.getuid!(),
    agentGid: process.getgid!(),
    agentUid: anotherUser,
  };
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true, owners });
  markRunnerAccountSignedIn(home, a, "claude", owners);
  chownSync(join(home, ".claude"), uid, process.getgid!());
  chmodSync(join(home, ".claude"), 0o2770);
  const write = () =>
    runnerAgentCredentials(root, owners).write(a, "claude", [
      { path: ".claude/paws-oauth.json", data: Buffer.from("{}").toString("base64") },
    ]);
  return { home, write };
}

test.skipIf(!folderOwnerChangeAllowed)(
  "a central credential lands in a .claude folder the agent user owns in the agent group",
  () => {
    const { home, write } = claudeFolderOwnedBy(anotherUser);
    write();
    expect(readFileSync(join(home, ".claude/paws-oauth.json"), "utf8")).toBe("{}");
  },
);

test.skipIf(!folderOwnerChangeAllowed)(
  "a central credential is refused for a .claude folder an unrelated user owns",
  () => {
    const { home, write } = claudeFolderOwnedBy(anotherUser + 1);
    expect(write).toThrow(/belongs to another user/);
    expect(() => statSync(join(home, ".claude/paws-oauth.json"))).toThrow();
  },
);

test("an agent config folder the runner can't fix is journaled once per folder per hour", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  for (const folder of [".claude", ".grok"]) {
    mkdirSync(join(root, folder));
    chmodSync(join(root, folder), 0o700);
  }
  let clock = 0;
  const lines: string[] = [];
  const refuse = () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  const restore = setJournalSink((line) => lines.push(line));
  try {
    for (const at of [0, 60_000, 3_599_999, 3_600_000]) {
      clock = at;
      shareAgentConfigFolders(root, owners, { now: () => clock, chmod: refuse });
      shareAgentConfigFolders(root, owners, { report: false, now: () => clock, chmod: refuse });
    }
  } finally {
    restore();
  }
  expect(lines.filter((line) => line.includes(join(root, ".grok")))).toHaveLength(2);
  expect(lines.filter((line) => line.includes(join(root, ".claude")))).toHaveLength(2);
  expect(lines[0]).toStartWith("runner agent config folder not shared with the agent group");
  expect(statSync(join(root, ".grok")).mode & 0o7777).toBe(0o700);
});

test("an agent home's .local without group access is repaired and gets a shared .local/share", () => {
  const root = agentHome();
  const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
  mkdirSync(join(root, ".local/state/wireplumber"), { recursive: true });
  chmodSync(join(root, ".local"), 0o2700);
  expect(shareRunnerAgentState(root, owners)).toEqual([]);
  const mode = (path: string) => statSync(join(root, path)).mode & 0o7777;
  expect(mode(".local")).toBe(0o2770);
  expect(mode(".local/share") & 0o2070).toBe(0o2070);
  expect(statSync(join(root, ".local/share")).gid).toBe(owners.agentGid);
});

test.skipIf(process.getuid?.() === 0)(
  "an agent state folder the runner can't read is named instead of failing",
  () => {
    const home = join(agentHome(), ".paws-accounts", b.bindingId);
    const owners = { runnerUid: process.getuid!(), agentGid: process.getgid!() };
    mkdirSync(join(home, ".local/share/opencode"), { recursive: true });
    chmodSync(join(home, ".local"), 0o660);
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    let problems: string[];
    try {
      problems = shareRunnerAgentState(home, owners);
    } finally {
      restore();
      chmodSync(join(home, ".local"), 0o700);
    }
    const named = `${join(home, ".local")} is not readable by the runner: mode 0660`;
    expect(problems).toEqual([named]);
    expect(lines.some((line) => line.includes(named))).toBe(true);
  },
);

test("unknown credential profiles, package overrides and mixed-path deliveries fail before writing", () => {
  const root = agentHome();
  const store = runnerAgentCredentials(root);
  for (const id of ["unknown", "grok"])
    expect(() => store.write(a, id as "claude", [])).toThrow("Unknown runner credential profile");
  const token = {
    path: ".claude/paws-oauth.json",
    data: Buffer.from("synthetic").toString("base64"),
  };
  for (const invalid of [".codex/auth.json", "../other", token.path])
    expect(() => store.write(a, "claude", [token, { ...token, path: invalid }])).toThrow(
      "Agent sign-in is unsafe",
    );
  expect(readdirSync(root)).toEqual([]);
  const provider = {
    providerId: "another",
    implementationVersion: "1.0.0",
    runnerIntegrationId: "plugin",
  };
  expect(ProviderCapabilitySchema.safeParse(provider).success).toBe(true);
  for (const extra of [{ profile: "claude" }, { path: token.path }, { env: "ANTHROPIC_API_KEY" }])
    expect(ProviderCapabilitySchema.safeParse({ ...provider, ...extra }).success).toBe(false);
});

test("Claude setup tokens, keys and rotating state stay in their own account", () => {
  const root = agentHome();
  const store = runnerAgentCredentials(root);
  const file = (path: string, payload: object) => ({
    path,
    data: Buffer.from(JSON.stringify(payload)).toString("base64"),
  });
  const key = file(".paws/api-key.json", {
    kind: "api_key",
    agent: "claude",
    key: "synthetic-key",
  });
  const stored = file(".claude/.credentials.json", {
    claudeAiOauth: { accessToken: "synthetic-access" },
  });
  const state = file(".claude/.claude.json", {
    oauthAccount: { emailAddress: "person@example.test" },
    other: "private",
  });
  const oauth = file(".claude/paws-oauth.json", { kind: "oauth_token", token: "synthetic-token" });
  expect(() => store.write(a, "claude", [key, stored, state])).toThrow("unsafe");
  expect(readdirSync(root)).toEqual([]);
  store.write(a, "claude", [key]);
  store.write(b, "claude", [stored, state]);
  const ha = runnerAccountHome(root, a);
  const hb = runnerAccountHome(root, b);
  expect(readFileSync(join(ha, key.path)).toString("base64")).toBe(key.data);
  expect(() => readFileSync(join(hb, key.path))).toThrow();
  expect(() => readFileSync(join(ha, stored.path))).toThrow();
  expect(() => store.write(a, "claude", [stored])).toThrow("unsafe");
  expect(() => store.write(b, "claude", [key])).toThrow("unsafe");
  writeFileSync(join(ha, stored.path), "mixed");
  expect(() => returnRunnerAgentCredentials(ha, "claude", execution, () => {})).toThrow("unsafe");
  rmSync(join(ha, stored.path));
  expect(() =>
    returnRunnerAgentCredentials(hb, "claude", execution, () => {
      throw new Error("return failed");
    }),
  ).toThrow("return failed");
  expect(runnerSignInsLeft(root)).toContain(`${b.bindingId}/${stored.path}`);
  const published: string[] = [];
  returnRunnerAgentCredentials(hb, "claude", execution, (files) => {
    published.push(...files.map((entry) => Buffer.from(entry.data, "base64").toString()));
  });
  expect(published.map((entry) => JSON.parse(entry))).toEqual([
    { claudeAiOauth: { accessToken: "synthetic-access" } },
    { oauthAccount: { emailAddress: "person@example.test" } },
  ]);
  expect(() => store.write(a, "claude", [oauth])).toThrow("unsafe");
  store.write(b, "claude", [oauth, stored]);
  for (const mode of [key, stored])
    expect(() => store.write(b, "claude", [mode])).toThrow("unsafe");
  expect(() => readFileSync(join(hb, stored.path))).toThrow();
  returnRunnerAgentCredentials(hb, "claude", other, () => {
    throw new Error("setup token must never be returned");
  });
  store.remove(a, "claude");
  expect(runnerSignInsLeft(root)).toEqual([`${b.bindingId}/${oauth.path}`]);
  store.remove(b, "claude");
  expect(runnerSignInsLeft(root)).toEqual([]);
});

test.each([".claude", ""])(
  "a redirected account path %s cannot return or delete another binding's sign-in",
  (subdir) => {
    const root = agentHome();
    const store = runnerAgentCredentials(root);
    store.write(a, "claude", []);
    const path = ".claude/.credentials.json";
    store.write(b, "claude", [{ path, data: Buffer.from("other").toString("base64") }]);
    const ha = runnerAccountHome(root, a);
    const hb = runnerAccountHome(root, b);
    rmSync(join(ha, subdir), { recursive: true });
    symlinkSync(join(hb, subdir), join(ha, subdir));
    let published = false;
    expect(() =>
      returnRunnerAgentCredentials(ha, "claude", execution, () => {
        published = true;
      }),
    ).toThrow();
    expect(published).toBe(false);
    expect(() => store.remove(a, "claude")).toThrow();
    expect(() =>
      store.write(a, "claude", [{ path, data: Buffer.from("wrong").toString("base64") }]),
    ).toThrow();
    expect(readFileSync(join(hb, path), "utf8")).toBe("other");
  },
);

test("return and sleep cleanup refuse redirected directories", () => {
  const root = agentHome(),
    otherHome = agentHome();
  const store = runnerAgentCredentials(root);
  store.write(a, "claude", []);
  const home = runnerAccountHome(root, a);
  const returned = join(home, ".paws-returned");
  symlinkSync(otherHome, returned);
  expect(() => writeReturnedCredentials(home, execution, "synthetic", true)).toThrow();
  expect(readdirSync(otherHome)).toEqual([]);
  expect(() => runnerSignInsLeft(root)).toThrow();
  rmSync(returned);
  writeReturnedCredentials(home, execution, "synthetic", true);
  expect(store.readReturned!(a, execution)?.toString()).toBe("synthetic");
  const staged = join(otherHome, ".credentials.json.old.tmp");
  writeFileSync(staged, "other");
  rmSync(join(home, ".claude"), { recursive: true });
  symlinkSync(otherHome, join(home, ".claude"));
  expect(() => runnerSignInsLeft(root)).toThrow();
  expect(readFileSync(staged, "utf8")).toBe("other");
});

test("only the reserved Codex package gets the runner's fixed sign-in paths", () => {
  const pin = {
    kind: "package",
    package: "@pmdroid/paws-plugin-codex",
    sha256: "0".repeat(64),
    version: "1.0.0",
  };
  const capability = {
    providerId: "codex",
    implementation: pin,
    implementationVersion: pin.version,
    runnerIntegrationId: "plugin",
  };
  expect(ProviderCapabilitySchema.safeParse(capability).success).toBe(true);
  for (const extra of [
    { package: "other" },
    { profile: "claude" },
    { path: ".codex/auth.json" },
    { env: "OPENAI_API_KEY" },
  ])
    expect(
      ProviderCapabilitySchema.safeParse({ ...capability, implementation: { ...pin, ...extra } })
        .success,
    ).toBe(false);

  const root = agentHome();
  const store = runnerAgentCredentials(root);
  for (const path of [
    "../.codex/auth.json",
    ".claude/.credentials.json",
    ".paws/agent-credential.json",
  ])
    expect(() => store.write(a, "codex", [{ path, data: "" }])).toThrow("unsafe");
  expect(readdirSync(root)).toEqual([]);
});

test("Codex device and API key accounts stay separate through rotation and interrupted return", () => {
  const root = agentHome();
  const store = runnerAgentCredentials(root);
  const device = (access: string) => ({
    path: ".codex/auth.json",
    data: Buffer.from(
      JSON.stringify({ tokens: { access_token: access, refresh_token: "" } }),
    ).toString("base64"),
  });
  const key = {
    path: ".paws/api-key.json",
    data: Buffer.from(
      JSON.stringify({ kind: "api_key", agent: "codex", key: "synthetic" }),
    ).toString("base64"),
  };
  const initial = device("old");
  const renewed = device("new");
  expect(() => store.write(a, "codex", [initial, key])).toThrow("unsafe");
  expect(readdirSync(root)).toEqual([]);
  store.write(a, "codex", [initial]);
  store.write(b, "codex", [key]);
  const home = runnerAccountHome(root, a);
  const otherHome = runnerAccountHome(root, b);
  expect(() => store.write(a, "codex", [key], true)).toThrow("unsafe");
  expect(() => store.write(b, "codex", [initial], true)).toThrow("unsafe");
  hold(home, other, root, live());
  store.write(a, "codex", [renewed], true);
  store.write(a, "codex", [initial]);
  expect(readFileSync(join(home, initial.path)).toString("base64")).toBe(renewed.data);
  releaseRunnerAccountHome(home, other);
  mkdirSync(join(home, ".paws"), { mode: 0o700 });
  writeFileSync(join(home, key.path), Buffer.from(key.data, "base64"));
  expect(() =>
    returnRunnerAgentCredentials(home, "codex", execution, () => {
      throw new Error("unexpected publish");
    }),
  ).toThrow("unsafe");
  rmSync(join(home, key.path));

  expect(() =>
    returnRunnerAgentCredentials(home, "codex", execution, () => {
      throw new Error("return interrupted");
    }),
  ).toThrow("return interrupted");
  const restarted = runnerAgentCredentials(root);
  expect(readFileSync(join(home, initial.path)).toString("base64")).toBe(renewed.data);
  returnRunnerAgentCredentials(home, "codex", execution, (files) =>
    expect(files).toEqual([renewed]),
  );
  expect(runnerSignInsLeft(root)).toEqual([`${b.bindingId}/${key.path}`]);
  expect(readFileSync(join(otherHome, key.path)).toString("base64")).toBe(key.data);
  restarted.remove(b, "codex");
  expect(runnerSignInsLeft(root)).toEqual([]);
});
