import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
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
  openRunnerWorkRoot,
  publishRunnerAccountHome,
  releaseRunnerAccountHome,
  runnerAccountBindings,
  runnerAccountHome,
  runnerAgentCredentials,
  returnRunnerAgentCredentials,
  runnerSignInsLeft,
  writeReturnedCredentials,
} from "./accounts";
import { ProviderCapabilitySchema } from "../runner-protocol";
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

test("two bindings get separate private homes, held only after a published sign-in", () => {
  const root = agentHome();
  expect(() => openRunnerAccountHome(root, a, "codex")).toThrow(/not signed in/);
  const homeA = openRunnerAccountHome(root, a, "codex", { signIn: true });
  const homeB = openRunnerAccountHome(root, b, "codex", { signIn: true });
  expect(homeA).toBe(join(root, ".paws-accounts", a.bindingId));
  expect(homeB).not.toBe(homeA);
  for (const folder of [".", ".claude", ".codex/sessions", ".grok", ".local/share", ".config"])
    expect(statSync(join(homeA, folder)).mode & 0o7777).toBe(0o700);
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

test("generated paths reject traversal and symlinks, and close open folders", () => {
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

  mkdirSync(join(root, ".paws-accounts"));
  chmodSync(join(root, ".paws-accounts"), 0o2775);
  const victim = openRunnerAccountHome(root, b, "claude", { signIn: true });
  symlinkSync(victim, join(root, ".paws-accounts", a.bindingId));
  expect(() => openRunnerAccountHome(root, a, "claude", { signIn: true })).toThrow(
    /not a private directory/,
  );
  expect(statSync(join(root, ".paws-accounts")).mode & 0o7777).toBe(0o700);
  chmodSync(join(victim, ".claude"), 0o777);
  openRunnerAccountHome(root, b, "claude", { signIn: true });
  expect(statSync(join(victim, ".claude")).mode & 0o7777).toBe(0o700);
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

test("a binding's manifest, holds and sign-in lock are private, and an open manifest is refused", () => {
  const root = agentHome();
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  markRunnerAccountSignedIn(home, a, "claude");
  expect(statSync(join(home, "account.json")).mode & 0o777).toBe(0o600);
  hold(home, execution, root, live());
  expect(statSync(join(home, ".paws-active", execution)).mode & 0o777).toBe(0o600);
  releaseRunnerAccountHome(home, execution);
  let lock = 0;
  publishRunnerAccountHome(home, execution, () => {
    lock = statSync(join(home, ".paws-publishing")).mode & 0o777;
  });
  expect(lock).toBe(0o600);
  chmodSync(join(home, "account.json"), 0o640);
  expect(() => openRunnerAccountHome(root, a, "claude")).toThrow(/manifest is unsafe/);
});

test("the work root is private, and a link in its place is refused", () => {
  const work = join(agentHome(), "home", "work");
  openRunnerWorkRoot(work);
  expect(statSync(work).mode & 0o7777).toBe(0o700);
  chmodSync(work, 0o2770);
  openRunnerWorkRoot(work);
  expect(statSync(work).mode & 0o7777).toBe(0o700);
  const outside = agentHome();
  chmodSync(outside, 0o755);
  rmSync(work, { recursive: true });
  symlinkSync(outside, work);
  expect(() => openRunnerWorkRoot(work)).toThrow(/not a private directory/);
  expect(statSync(outside).mode & 0o777).toBe(0o755);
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
