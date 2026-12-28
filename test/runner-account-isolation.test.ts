import { codexSignIn } from "./runner-account-home";
import { serverIdentity } from "./local/runner-daemon";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  markRunnerAccountSignedIn,
  runnerAgentCredentials,
  onTmpfs,
  openRunnerAccountHome,
  publishRunnerAccountHome,
  runnerAccountCache,
  type RunnerJob,
} from "../src/runner-execution";
import { ulid } from "../src/core";
import { accountHomeEnv } from "../src/acp";
import type { RunnerAccount } from "../src/runner-protocol";
import { executeRunnerCommand } from "../src/runner-worker";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function runnerHomeRoot(prefix: string) {
  const parent = onTmpfs(tmpdir()) ? join(import.meta.dir, "..", "out") : tmpdir();
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, prefix));
  roots.push(root);
  expect(onTmpfs(root)).toBe(false);
  return root;
}

const a: RunnerAccount = {
  accountId: "01JACCOUNTA000000000000000",
  bindingId: "01JBINDINGA000000000000000",
};
const b: RunnerAccount = {
  accountId: "01JACCOUNTB000000000000000",
  bindingId: "01JBINDINGB000000000000000",
};

function seedCodex(root: string, account: RunnerAccount, token: string) {
  const home = openRunnerAccountHome(root, account, "codex", { signIn: true });
  publishRunnerAccountHome(home, "01J00000000000000000000009", () => {
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ token }));
    markRunnerAccountSignedIn(home, account, "codex");
  });
  return home;
}

async function check(
  root: string,
  account?: RunnerAccount,
  agent: "codex" | "claude" = "codex",
  managed: boolean | ((home: string, at: number) => void) = false,
) {
  const outputDirectory = temporary("paws-account-output-");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const script = join(outputDirectory, "..", `${Date.now()}-script.json`);
  writeFileSync(script, JSON.stringify({ model: "fixture-model", steps: [{ type: "hang" }] }));
  roots.push(script);
  const job: RunnerJob = {
    executionId: ulid(),
    ...(managed
      ? { credentials: { certificate: (await serverIdentity(join(root, "keys"))).cert } }
      : {}),
    command: {
      id: "check",
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: 1,
      expiresAt: Date.now() + 60_000,
      type: "login_check",
      agent,
      ...(account ? { account } : {}),
    },
  };
  const reads: NodeJS.ProcessEnv[] = [];
  const fake = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
  const result = await executeRunnerCommand({
    job,
    outputDirectory,
    workRoot: work,
    home: root,
    resultsGid: process.getgid!(),
    launch: {
      command: process.execPath,
      args: [fake, join(outputDirectory, "..", `${Date.now()}-trace.json`), script],
      env: {
        HOME: "/elsewhere",
        CODEX_HOME: "/elsewhere/.codex",
        XDG_DATA_HOME: "/elsewhere/share",
        XAI_API_KEY: "synthetic-xai-key",
      },
    },
    loginCommand: async (_command, _args, env) => {
      reads.push(env);
      if (typeof managed === "function") managed(env.CODEX_HOME!, 300);
      return {
        exitCode: 0,
        stdout:
          agent === "claude"
            ? JSON.stringify({ loggedIn: true, authMethod: "oauth_token" })
            : "Logged in",
        stderr: "",
      };
    },
    claudeRateLimits: async () => null,
    codexRateLimits: async (env) => {
      if (managed) reads.push(env);
      if (typeof managed === "function") managed(env.CODEX_HOME!, 200);
      return { rateLimits: {} };
    },
  });
  const files = readdirSync(outputDirectory).map((name) =>
    readFileSync(join(outputDirectory, name), "utf8"),
  );
  return { result, reads, files };
}

test("checks run with their binding's home and never see another account's secrets", async () => {
  const root = runnerHomeRoot("paws-account-check-");
  const home = seedCodex(root, a, "synthetic-token-a");
  seedCodex(root, b, "synthetic-token-b");
  const named = await check(root, a);
  expect(named.result.login?.authenticated).toBe(true);
  const env = named.reads[0]!;
  expect(env.HOME).toBe(home);
  expect(env.CODEX_HOME).toBe(join(home, ".codex"));
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude"));
  expect(env.XDG_DATA_HOME).toBe(join(home, ".local", "share"));
  expect(env.XDG_CONFIG_HOME).toBe(join(home, ".config"));
  const disk = runnerAccountCache(root, home);
  expect(env.XDG_STATE_HOME).toBe(disk?.state ?? join(home, ".local", "state"));
  expect(env.XDG_CACHE_HOME).toBe(disk?.cache ?? join(home, ".cache"));
  expect(env.MISE_DATA_DIR).toBe(join(root, ".local", "share", "mise"));
  expect(env.XAI_API_KEY).toBeUndefined();
  const persisted = JSON.stringify([named.result, ...named.files]);
  for (const secret of ["synthetic-token-a", "synthetic-token-b", "synthetic-xai-key"])
    expect(persisted).not.toContain(secret);

  const unnamed = await check(root);
  expect(unnamed.reads).toEqual([]);
  expect(unnamed.result.run).toMatchObject({
    authRequired: true,
    errorMessage: "No signed-in codex account on this runner",
  });
  expect(unnamed.result.login).toMatchObject({ authenticated: false, method: "none" });
}, 30_000);

const shmTmpfs = existsSync("/dev/shm") && onTmpfs("/dev/shm");

test.skipIf(!shmTmpfs)("a normal runner keeps caches in an account home on tmpfs", () => {
  const root = mkdtempSync("/dev/shm/paws-account-cache-");
  roots.push(root);
  const home = openRunnerAccountHome(root, a, "codex", { signIn: true });
  expect(onTmpfs(home)).toBe(true);
  expect(runnerAccountCache(root, home, false)).toBeNull();
  expect(readdirSync(root)).not.toContain(".paws-account-caches");
});

test.skipIf(!shmTmpfs)("an issue VM moves caches out of the tmpfs account home to disk", () => {
  const root = runnerHomeRoot("paws-account-cache-");
  const accounts = mkdtempSync("/dev/shm/paws-account-homes-");
  roots.push(accounts);
  const home = join(accounts, a.bindingId);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const disk = runnerAccountCache(root, home, true);
  expect(disk?.cache).toBe(join(root, ".paws-account-caches", a.bindingId));
  expect(onTmpfs(disk!.cache)).toBe(false);
  expect(onTmpfs(disk!.state)).toBe(false);
  expect(onTmpfs(realpathSync(join(home, ".codex", "sessions")))).toBe(false);
});

const linkable = (() => {
  const root = temporary("paws-account-link-");
  try {
    symlinkSync(root, join(root, "link"));
    return true;
  } catch (error) {
    if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return false;
  }
})();

const DISK_FOLDERS = [
  ".claude/projects",
  ".claude/todos",
  ".claude/shell-snapshots",
  ".codex/sessions",
  ".codex/log",
];

test.skipIf(!linkable)(
  "an issue VM keeps session and state data on disk and credentials in the account home",
  () => {
    const root = temporary("paws-account-state-");
    const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
    writeFileSync(join(home, ".claude", ".credentials.json"), "{}", { mode: 0o600 });
    writeFileSync(join(home, ".codex", "auth.json"), "{}", { mode: 0o600 });
    mkdirSync(join(home, ".claude", "projects"));
    writeFileSync(join(home, ".claude", "projects", "earlier.jsonl"), "{}\n");
    const other = join(home, ".paws-active", "01J0000000000000000000EXE2");
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, JSON.stringify({ scope: "0123456789abcdef" }));
    runnerAccountCache(root, home, true, "01J0000000000000000000EXE1");
    expect(lstatSync(join(home, ".claude", "projects")).isDirectory()).toBe(true);
    rmSync(other);
    const disk = runnerAccountCache(root, home, true)!;
    const state = join(root, ".paws-account-state", a.bindingId);
    const env = accountHomeEnv(home, disk);
    expect(env.XDG_STATE_HOME).toBe(join(state, ".local", "state"));
    expect(env.XDG_DATA_HOME).toBe(join(home, ".local", "share"));
    expect(statSync(env.XDG_STATE_HOME!).mode & 0o777).toBe(0o700);
    for (const folder of DISK_FOLDERS) {
      expect(lstatSync(join(home, folder)).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(home, folder))).toBe(realpathSync(join(state, folder)));
      expect(statSync(join(state, folder)).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(join(state, ".claude", "projects"))).toEqual(["earlier.jsonl"]);
    expect(readdirSync(join(home, ".claude"))).not.toContain("projects.paws-moved");
    for (const credential of [".claude/.credentials.json", ".codex/auth.json"])
      expect(lstatSync(join(home, credential)).isFile()).toBe(true);
    expect(openRunnerAccountHome(root, a, "claude", { signIn: true })).toBe(home);
    expect(runnerAccountCache(root, home, true)).toEqual(disk);
    rmSync(join(home, ".codex", "sessions"));
    symlinkSync(temporary("paws-account-elsewhere-"), join(home, ".codex", "sessions"));
    expect(() => openRunnerAccountHome(root, a, "claude", { signIn: true })).toThrow(
      "not a private directory",
    );
  },
);

test("without the issue VM marker, session and state data stay in the account home", () => {
  const root = temporary("paws-account-state-");
  const home = openRunnerAccountHome(root, a, "claude", { signIn: true });
  expect(runnerAccountCache(root, home, false)).toBeNull();
  expect(accountHomeEnv(home, null).XDG_STATE_HOME).toBe(join(home, ".local", "state"));
  expect(lstatSync(join(home, ".codex", "sessions")).isDirectory()).toBe(true);
  expect(readdirSync(root)).not.toContain(".paws-account-state");
});

test("a named check reports a missing sign-in without opening the default home", async () => {
  const root = temporary("paws-account-missing-");
  writeFileSync(join(root, "marker"), "");
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "auth.json"), JSON.stringify({ token: "synthetic-default" }));
  const named = await check(root, a);
  expect(named.result.run).toMatchObject({
    authRequired: true,
    errorMessage: "No signed-in codex account on this runner",
  });
  expect(named.result.login).toEqual({ agent: "codex", authenticated: false, method: "none" });
  expect(named.reads).toEqual([]);
  expect(named.files.join()).not.toContain("synthetic-default");
});

test("Claude token login checks receive the account credential", async () => {
  const root = temporary("paws-claude-check-");
  runnerAgentCredentials(root).write(a, "claude", [
    {
      path: ".claude/paws-oauth.json",
      data: Buffer.from(
        JSON.stringify({
          kind: "oauth_token",
          token: "sk-ant-oat01-fixture",
          createdAt: 1,
          expiresAt: 9999999999999,
        }),
      ).toString("base64"),
    },
  ]);
  const checked = await check(root, a, "claude");
  expect(checked.reads[0]!.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-fixture");
  expect(checked.result.login?.authenticated).toBe(true);
});

test("a managed Codex login and rate check use the same turn home", async () => {
  const root = runnerHomeRoot("paws-managed-codex-");
  const home = seedCodex(root, a, "fixture");
  writeFileSync(join(home, ".codex/auth.json"), codexSignIn(100));
  let verified = false;
  const { reads } = await check(root, a, "codex", (dir, at) => {
    if (at === 200)
      verified =
        readFileSync(join(dir, "../observed/.codex/auth.json"), "utf8") === codexSignIn(300);
    writeFileSync(join(dir, "rotation"), codexSignIn(at));
    renameSync(join(dir, "rotation"), join(dir, "auth.json"));
  });
  expect(verified).toBe(true);
  expect(reads).toHaveLength(2);
  expect(reads[0]?.CODEX_HOME).toContain("/.paws-codex-");
  expect(reads[1]?.CODEX_HOME).toBe(reads[0]?.CODEX_HOME);
});

test.each(["claude", "codex"] as const)(
  "managed %s key probes isolate bindings and keep results secret-free",
  async (agent) => {
    const root = runnerHomeRoot("paws-managed-key-");
    const filesFor = (key: string) => [
      {
        path: ".paws/api-key.json",
        data: Buffer.from(JSON.stringify({ agent, kind: "api_key", key })).toString("base64"),
      },
    ];
    const credentials = runnerAgentCredentials(root);
    const variable = agent === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
    const other = agent === "claude" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const first = "synthetic-first-" + agent;
    const second = "synthetic-second-" + agent;
    credentials.write(a, agent, filesFor(first));
    credentials.write(b, agent, filesFor(second));
    for (const [account, expected] of [
      [a, first],
      [b, second],
    ] as const) {
      const { reads, files, result } = await check(root, account, agent, true);
      expect(reads).toHaveLength(agent === "codex" ? 2 : 1);
      for (const env of reads) {
        expect(env[variable]).toBe(expected);
        expect(env[other]).toBeUndefined();
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
        expect(env.OPENROUTER_API_KEY).toBeUndefined();
        expect(JSON.stringify(env)).not.toContain(expected === first ? second : first);
      }
      const recorded = JSON.stringify([files, result]);
      for (const key of [first, second]) {
        expect(recorded).not.toContain(key);
        expect(recorded).not.toContain(filesFor(key)[0]!.data);
      }
    }
  },
);

test("a login replacement for another Codex account blocks the rate check", async () => {
  const root = runnerHomeRoot("paws-changed-account-");
  const home = seedCodex(root, a, "fixture");
  writeFileSync(join(home, ".codex/auth.json"), codexSignIn(100));
  const calls: number[] = [];
  let dir = "";
  try {
    await expect(
      check(root, a, "codex", (folder, at) => {
        dir = folder;
        calls.push(at);
        writeFileSync(join(dir, "rotation"), codexSignIn(at, "other"));
        renameSync(join(dir, "rotation"), join(dir, "auth.json"));
      }),
    ).rejects.toThrow("Codex sign-in return");
    expect(calls).toEqual([300]);
  } finally {
    if (dir && dirname(dir).startsWith("/dev/shm/.paws-codex-"))
      rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("the runner binds a routed key to the signed account before installing it", () => {
  const root = runnerHomeRoot("paws-routed-");
  const credentials = runnerAgentCredentials(root);
  const route = {
    accountId: a.accountId,
    method: "openrouter",
    revision: 2,
    agent: "claude",
    model: "example/one:free",
  } as const;
  const account = { ...a, route };
  const file = (saved?: unknown) => ({
    path: ".paws/api-key.json",
    data: Buffer.from(
      JSON.stringify({ kind: "api_key", agent: "claude", key: "fixture", route: saved }),
    ).toString("base64"),
  });
  for (const other of [
    undefined,
    { ...route, revision: 1 },
    { ...route, accountId: b.accountId },
    { ...route, model: "example/two:free" },
  ])
    expect(() => credentials.write(account, "claude", [file(other)])).toThrow("unsafe");
  expect(() => credentials.write(a, "claude", [file(route)])).toThrow("unsafe");
  expect(() => credentials.write(account, "claude", [])).toThrow("unsafe");
  expect(readdirSync(root)).toEqual([]);
  credentials.write(account, "claude", [file(route)]);
  const home = openRunnerAccountHome(root, account, "claude");
  expect(JSON.parse(readFileSync(join(home, ".paws/api-key.json"), "utf8")).route).toEqual(route);
});
