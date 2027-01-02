import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { accountHomeEnv } from "../src/acp";
import { runnerSleepLeftovers } from "../src/runner-cli";
import { isTemporaryFailure, openRunnerDaemon } from "../src/runner-daemon";
import {
  onTmpfs,
  openRunnerAccountHome,
  removeRunnerSignIn,
  runnerAccountCache,
  runnerAgentCredentials,
} from "../src/runner-execution";
import {
  providerAccessFiles,
  runnerCommandEnvelope,
  RunnerCredentialRefreshRequestSchema,
  ProviderRefreshUnavailable,
  ProviderSignInRefused,
  SIGN_IN_REFUSED,
  SIGN_IN_RETRY,
  type RunnerAgentCredentialFiles,
  type RunnerCommand,
} from "../src/runner-protocol";
import { workspaceTokenHash } from "../src/workspace";
import { SERVER_TLS } from "./fixtures/server-tls";
import { workAnswer } from "./paws-refusal";
import { runnerToken, serveRunners } from "./runner-address";

const account = { accountId: "account-1", bindingId: "binding-1" };
const shmTmpfs = existsSync("/dev/shm") && onTmpfs("/dev/shm");
const EXECUTION = "01J0000000000000000000EXE1";
const HOUR = 3_600_000;
const START = Date.now() + 1000;
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const claude = (accessToken: string, expiresAt = START + HOUR) => [
  {
    path: ".claude/.credentials.json",
    data: encoded({ claudeAiOauth: { accessToken, refreshToken: null, expiresAt } }),
  },
  { path: ".claude/.claude.json", data: encoded({ oauthAccount: { id: "a" } }) },
];
const setupToken = (token: string) => [
  { path: ".claude/paws-oauth.json", data: encoded({ kind: "oauth_token", token }) },
];
const apiKey = (agent: string, key: string) => [
  { path: ".paws/api-key.json", data: encoded({ kind: "api_key", agent, key }) },
];
const codex = (access: string, expiresAt = START + HOUR) => [
  {
    path: ".codex/auth.json",
    data: encoded({
      auth_mode: "chatgpt",
      tokens: {
        access_token: `e30.${Buffer.from(JSON.stringify({ exp: expiresAt / 1000 })).toString("base64url")}.${access}`,
        refresh_token: "",
      },
    }),
  },
];
const stored = claude("access-one");

const plugin = {
  providerId: "fixture-agent",
  implementationVersion: "1.0.0",
  runnerIntegrationId: "codex" as const,
};
type Ask = z.infer<typeof RunnerCredentialRefreshRequestSchema>;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function folder(prefix: string) {
  const path = mkdtempSync(prefix);
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const refreshRefused = (status: number) =>
  workAnswer(
    status === 409
      ? new ProviderSignInRefused()
      : status === 503
        ? new ProviderRefreshUnavailable()
        : new Error("private"),
  );

async function withRunner(
  run: (runner: {
    daemon: ReturnType<typeof openRunnerDaemon>;
    restart: () => ReturnType<typeof openRunnerDaemon>;
    home: string;
    root: string;
    at: (path: string) => string;
    plane: {
      commands: () => RunnerCommand[];
      runnerId: string;
      revoke: () => void;
      version: number;
      delivered: boolean;
      fault: number;
      files: RunnerAgentCredentialFiles;
      now: number;
      asks: Ask[];
      protocols: number[];
      bodies: string[];
    };
  }) => Promise<void>,
  options: {
    issueVm?: boolean;
    refresh?: (input: Ask) => Response | Promise<Response>;
    pluginBinding?: boolean;
  } = {},
) {
  const root = folder(join(tmpdir(), "paws-runner-credentials-"));
  const { issueVm = false } = options;
  const home = join(issueVm ? folder("/dev/shm/paws-issue-vm-") : root, "agent-home");
  mkdirSync(home, { mode: 0o700 });
  const active = new Set<string>();
  let joins = 0;
  const plane = {
    files: stored as RunnerAgentCredentialFiles,
    now: START,
    asks: [] as Ask[],
    protocols: [] as number[],
    bodies: [] as string[],
    commands: (): RunnerCommand[] => [],
    runnerId: "runner-local",
    revoke: () => active.clear(),
    version: 3,
    delivered: true,
    fault: 0,
  };
  const address = await serveRunners({
    authorize: async (tokenHash) => (active.has(tokenHash) ? { id: plane.runnerId } : null),
    async enroll() {
      const joined = runnerToken("abc"[joins++]);
      active.add(workspaceTokenHash(joined));
      return Response.json({
        runnerId: plane.runnerId,
        workspaceId: "workspace-local",
        status: "approved",
        runnerToken: joined,
      });
    },
    async route(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST" ? await request.text() : "";
      plane.bodies.push(body);
      if (path === "/v1/heartbeat") {
        const sent = JSON.parse(body) as { accounts?: { protocol: number } };
        if (sent.accounts) plane.protocols.push(sent.accounts.protocol);
        return Response.json({ leases: [], fenced: [] });
      }
      if (path === "/v1/commands")
        return Response.json({
          commands: plane.commands().map((command) => ({
            ...runnerCommandEnvelope(command),
            ...(plane.delivered
              ? { credential: { version: plane.version, files: plane.files } }
              : {}),
          })),
        });
      if (path.endsWith("/ack")) return Response.json({ ok: true });
      if (path === "/v1/agent-credentials/refresh") {
        const input = RunnerCredentialRefreshRequestSchema.parse(JSON.parse(body));
        plane.asks.push(input);
        if (options.refresh) return options.refresh(input);
        if (plane.fault) return refreshRefused(plane.fault);
        return Response.json(
          plane.version > (input.afterVersion ?? 0)
            ? { state: "ready", version: plane.version, files: plane.files }
            : { state: "wait" },
        );
      }
      return Response.json({ error: "unknown" }, { status: 404 });
    },
  });
  const open = () =>
    openRunnerDaemon({
      root: join(root, "daemon"),
      controlPlaneUrl: address.origin,
      serverCa: SERVER_TLS.cert,
      agentCredentials: runnerAgentCredentials(home, issueVm),
      accountBindings: () =>
        options.pluginBinding
          ? [{ bindingId: account.bindingId, agent: plugin.providerId, provider: plugin }]
          : [{ bindingId: account.bindingId, agent: "claude" }],
      ...(issueVm
        ? {
            memorySignIns: () => onTmpfs(home),
            signInsLeft: () => runnerSleepLeftovers(home, true, home),
          }
        : {}),
      now: () => plane.now,
    });
  let daemon = open();
  const restart = () => {
    daemon.close();
    daemon = open();
    return daemon;
  };
  try {
    await daemon.enroll("credential-proof", "t".repeat(43));
    const at = (path: string) => join(home, ".paws-accounts", account.bindingId, path);
    await run({ daemon, restart, home, root, at, plane });
  } finally {
    daemon.close();
    await address.stop();
  }
}

const beat = (daemon: ReturnType<typeof openRunnerDaemon>) =>
  daemon.heartbeat(undefined, undefined, []);

const command = (id: string, agent: "claude" | "codex" | "opencode" = "claude"): RunnerCommand => ({
  id,
  type: "login_check",
  runnerId: "runner-local",
  workspaceId: "workspace-local",
  issuedAt: START,
  expiresAt: START + 3 * HOUR,
  agent,
  account,
});
function hold(accountHome: string, execution = EXECUTION) {
  const active = join(accountHome, ".paws-active");
  mkdirSync(active, { recursive: true });
  writeFileSync(join(active, execution), JSON.stringify({ scope: "0123456789abcdef" }));
  return () => rmSync(join(active, execution));
}

test.each([
  ["claude", "browser sign-in", stored],
  ["claude", "setup token", setupToken("sk-ant-oat01-fixture")],
  ["claude", "API key", apiKey("claude", "key-fixture")],
  ["codex", "sign-in", codex("fixture")],
  ["codex", "API key", apiKey("codex", "key-fixture")],
  ["opencode", "API key", apiKey("opencode", "key-fixture")],
] as const)(
  "%s: a %s is on the disk only for the turn, and what the agent made of it stays here",
  async (agent, _kind, files) => {
    const signIn = files[0]!;
    await withRunner(async ({ daemon, home, at, plane }) => {
      plane.files = [...files];
      plane.commands = () => [command("turn", agent)];
      const polled = await daemon.pollCommands();
      expect(polled.rejected).toEqual([]);
      const path = at(signIn.path);
      expect(existsSync(path)).toBe(false);
      expect(daemon.carriesCredential("turn")).toBe(false);

      await daemon.prepareCredentials("turn");
      expect(plane.asks).toEqual([]);
      expect(daemon.carriesCredential("turn")).toBe(true);
      expect(readFileSync(path, "base64")).toBe(signIn.data);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const state = at(".claude/.claude.json");
      if (files.length > 1)
        writeFileSync(state, JSON.stringify({ oauthAccount: { id: "a" }, seen: true }));
      writeFileSync(path, '{"changed":"by-the-agent"}');

      daemon.releaseCredentials("turn");
      expect(existsSync(path)).toBe(false);
      expect(daemon.carriesCredential("turn")).toBe(false);
      expect(runnerSleepLeftovers(home)).toEqual([]);
      if (files.length > 1) expect(JSON.parse(readFileSync(state, "utf8")).seen).toBe(true);
      await daemon.acknowledgeCommand("turn");
      await beat(daemon);
      const text = Buffer.from(signIn.data, "base64").toString();
      for (const body of plane.bodies) {
        expect(body).not.toContain(signIn.data);
        expect(body).not.toContain(text);
        expect(body).not.toContain("by-the-agent");
      }
      expect(readdirSync(at("."))).not.toContain(".paws-returned");
    });
  },
);

test.each([
  ["codex", codex("old")[0]!, codex("new", START + 2 * HOUR)[0]!],
  ["claude", claude("old")[0]!, claude("new", START + 2 * HOUR)[0]!],
] as const)(
  "a %s turn that outlasts its access gets the next one from Paws before it ends",
  async (agent, first, second) => {
    await withRunner(async ({ daemon, at, plane }) => {
      plane.files = [first];
      plane.commands = () => [command("long", agent)];
      await daemon.pollCommands();
      await daemon.prepareCredentials("long");
      const access = () => readFileSync(at(first.path), "base64");
      const release = hold(at("."));
      plane.now = START + HOUR - 600_001;
      await daemon.prepareCredentials("long");
      expect(plane.asks).toEqual([]);

      plane.now = START + HOUR - 600_000;
      await daemon.prepareCredentials("long");
      plane.fault = 503;
      await daemon.prepareCredentials("long");
      expect(plane.asks.map(({ afterVersion }) => afterVersion)).toEqual([3, 3]);
      expect(access()).toBe(first.data);
      expect(daemon.carriesCredential("long")).toBe(true);

      plane.fault = 0;
      plane.version++;
      plane.files = [second];
      await Promise.all([daemon.prepareCredentials("long"), daemon.prepareCredentials("long")]);
      expect(plane.asks).toHaveLength(3);
      expect(access()).toBe(second.data);
      await daemon.prepareCredentials("long");
      expect(plane.asks).toHaveLength(3);

      plane.now = START + 2 * HOUR;
      plane.fault = 409;
      await expect(daemon.prepareCredentials("long")).rejects.toThrow(SIGN_IN_REFUSED);
      release();
      daemon.releaseCredentials("long");
      expect(existsSync(at(first.path))).toBe(false);
    });
  },
);

test("a delivery that ends too soon to start with is replaced by what Paws has now", async () => {
  await withRunner(async ({ daemon, at, plane }) => {
    plane.files = claude("ending", START + 30_000);
    plane.commands = () => [command("late")];
    await daemon.pollCommands();
    plane.version++;
    plane.files = claude("fresh");
    await daemon.prepareCredentials("late");
    expect(plane.asks).toHaveLength(1);
    expect(readFileSync(at(stored[0]!.path), "utf8")).toContain("fresh");
  });
});

test("a turn without a usable sign-in is refused and leaves nothing", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.delivered = false;
    plane.fault = 409;
    plane.commands = () => [command("refused")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    await expect(daemon.prepareCredentials("refused")).rejects.toThrow(SIGN_IN_REFUSED);
    expect(daemon.carriesCredential("refused")).toBe(false);
    daemon.releaseCredentials("refused");
    expect(runnerSleepLeftovers(home)).toEqual([]);
  });
});

test("an answer that comes after the turn ended is not written", async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  await withRunner(
    async ({ daemon, home, plane }) => {
      plane.delivered = false;
      plane.commands = () => [command("gone")];
      await daemon.pollCommands();
      const preparing = daemon.prepareCredentials("gone");
      await asked.promise;
      daemon.releaseCredentials("gone");
      answer.resolve();
      await expect(preparing).rejects.toThrow(SIGN_IN_RETRY);
      expect(daemon.carriesCredential("gone")).toBe(false);
      expect(runnerSleepLeftovers(home)).toEqual([]);
    },
    {
      async refresh() {
        asked.resolve();
        await answer.promise;
        return Response.json({ state: "ready", version: 3, files: stored });
      },
    },
  );
});

test("plugin sign-in stays off the disk until preparation, refetches after restart and rotates during work", async () => {
  const calls: (number | undefined)[] = [];
  const tokenFiles = (accessToken: string, now: number) =>
    providerAccessFiles(
      { provider: plugin, auth: "access-only", publicFields: {} },
      { accessToken, expiresAt: now + 100_000, fields: {} },
      now,
    );
  let at = Date.now();
  let fault = 0;
  await withRunner(
    async ({ daemon, restart, plane, home }) => {
      const run: RunnerCommand = {
        id: "plugin-command",
        type: "run",
        runnerId: plane.runnerId,
        workspaceId: "workspace-local",
        runId: "plugin-run",
        itemId: "plugin-item",
        generation: 1,
        issuedAt: plane.now,
        expiresAt: plane.now + 600_000,
        account,
        profile: { agent: plugin.providerId, model: null },
        prompt: "Test",
        provider: { ...plugin, settingsSnapshotId: "a".repeat(64) },
        repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
      };
      plane.commands = () => [run];
      at = plane.now;
      plane.files = tokenFiles("initial", at);
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      const path = join(home, ".paws-accounts", account.bindingId, ".paws/agent-credential.json");
      expect(existsSync(path)).toBe(false);
      await daemon.prepareCredentials(run.id);
      const read = () => JSON.parse(readFileSync(path, "utf8")).accessToken;
      expect(read()).toBe("initial");
      expect(calls).toEqual([]);
      await daemon.acknowledgeCommand(run.id);
      daemon = restart();
      await daemon.prepareCredentials(run.id);
      expect(read()).toBe("recovered");
      plane.now = at += 55_000;
      fault = 503;
      await daemon.prepareCredentials(run.id);
      expect(read()).toBe("recovered");
      fault = 0;
      await Promise.all([daemon.prepareCredentials(run.id), daemon.prepareCredentials(run.id)]);
      expect(read()).toBe("rotated");
      expect(calls).toEqual([undefined, undefined, 4, 4]);
      plane.now = at += 55_000;
      fault = 403;
      await expect(daemon.prepareCredentials(run.id)).rejects.toThrow("Retry");
      fault = 409;
      await expect(daemon.prepareCredentials(run.id)).rejects.toThrow("Sign in again");
      fault = 503;
      plane.now = at += 45_000;
      await expect(daemon.prepareCredentials(run.id)).rejects.toThrow("Retry");
      fault = 0;
      await expect(daemon.prepareCredentials(run.id)).rejects.toThrow("Retry");
      expect(read()).toBe("rotated");
      daemon.releaseCredentials(run.id);
      expect(existsSync(path)).toBe(false);
    },
    {
      pluginBinding: true,
      async refresh(input) {
        const { afterVersion } = input;
        calls.push(afterVersion);
        if (calls.length === 1) return Response.json({ state: "wait" });
        if (fault) return refreshRefused(fault);
        const version = calls.length > 4 ? 3 : calls.length + 2;
        return Response.json({
          state: "ready",
          version,
          files: tokenFiles(afterVersion === undefined ? "recovered" : "rotated", at),
        });
      },
    },
  );
}, 30000);

test("a restarted runner asks again for a live turn and removes what a dead one left", async () => {
  await withRunner(async ({ daemon, restart, home, at, plane }) => {
    plane.commands = () => [command("before")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("before");
    const path = at(stored[0]!.path);
    const release = hold(at("."));
    daemon = restart();
    await beat(daemon);
    expect(existsSync(path)).toBe(true);
    expect(daemon.carriesCredential("before")).toBe(false);
    await daemon.prepareCredentials("before");
    expect(plane.asks).toEqual([{ accountId: account.accountId, commandId: "before" }]);
    expect(daemon.carriesCredential("before")).toBe(true);

    daemon = restart();
    release();
    await beat(daemon);
    expect(existsSync(path)).toBe(false);
    expect(runnerSleepLeftovers(home)).toEqual([]);
  });
}, 30_000);

test("a released turn that a worker still held is cleaned up with the next heartbeat", async () => {
  await withRunner(async ({ daemon, home, at, plane }) => {
    plane.commands = () => [command("held")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("held");
    const release = hold(at("."));
    daemon.releaseCredentials("held");
    await beat(daemon);
    expect(existsSync(at(stored[0]!.path))).toBe(true);
    release();
    await beat(daemon);
    expect(runnerSleepLeftovers(home)).toEqual([]);
  });
});

test.each([
  ["claude", "a link", stored],
  ["codex", "a file", codex("fixture")],
] as const)(
  "a %s turn that puts %s in place of its folder ends, leaves no sign-in and lets the VM sleep",
  async (agent, kind, files) => {
    await withRunner(async ({ daemon, root, home, at, plane }) => {
      plane.files = [...files];
      plane.commands = () => [command("moved", agent), command("again", agent)];
      await daemon.pollCommands();
      await daemon.prepareCredentials("moved");
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      const kept = join(elsewhere, files[0]!.path.split("/")[1]!);
      writeFileSync(kept, "not a sign-in");
      const agentFolder = at(`.${agent}`);
      rmSync(agentFolder, { recursive: true });
      if (kind === "a link") symlinkSync(elsewhere, agentFolder);
      else writeFileSync(agentFolder, "");

      expect(() => daemon.releaseCredentials("moved")).not.toThrow();
      expect(existsSync(agentFolder)).toBe(false);
      expect(readFileSync(kept, "utf8")).toBe("not a sign-in");
      expect(runnerSleepLeftovers(home)).toEqual([]);

      await daemon.prepareCredentials("again");
      expect(readFileSync(at(files[0]!.path), "base64")).toBe(files[0]!.data);
    });
  },
);

test("an outage before the first sign-in says that it is one, and the next try gets it", async () => {
  await withRunner(async ({ daemon, plane }) => {
    plane.delivered = false;
    plane.fault = 503;
    plane.commands = () => [command("early")];
    await daemon.pollCommands();
    const error = await daemon.prepareCredentials("early").catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(SIGN_IN_RETRY);
    expect(isTemporaryFailure((error as Error).cause)).toBe(true);
    plane.fault = 0;
    await daemon.prepareCredentials("early");
    expect(daemon.carriesCredential("early")).toBe(true);
  });
});

test("re-enrolling forgets the sign-ins of the retired identity", async () => {
  await withRunner(async ({ daemon, at, plane }) => {
    plane.commands = () => [command("check-20")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("check-20");
    const credentials = at(stored[0]!.path);
    expect(existsSync(credentials)).toBe(true);
    plane.revoke();
    plane.runnerId = "runner-next";
    await daemon.enroll("credential-proof", "t".repeat(43));
    expect(daemon.carriesCredential("check-20")).toBe(false);
    expect(existsSync(credentials)).toBe(false);
    plane.commands = () => [{ ...command("check-21"), runnerId: "runner-next" }];
    const polled = await daemon.pollCommands();
    expect(polled.rejected).toEqual([]);
    expect(polled.commands.map(({ id }) => id)).toEqual(["check-21"]);
    await daemon.prepareCredentials("check-21");
    expect(readFileSync(credentials, "base64")).toBe(stored[0]!.data);
  });
}, 30_000);

test("a sign-in that can't be written fails its turn and not the poll", async () => {
  await withRunner(async ({ daemon, home, at, plane }) => {
    runnerAgentCredentials(home).write(account, "claude", []);
    rmSync(at("."), { recursive: true });
    symlinkSync(home, join(home, ".paws-accounts", account.bindingId));
    plane.commands = () => [command("unsafe")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    await expect(daemon.prepareCredentials("unsafe")).rejects.toThrow(SIGN_IN_RETRY);
    expect(daemon.carriesCredential("unsafe")).toBe(false);
    expect(() => daemon.releaseCredentials("unsafe")).not.toThrow();
    rmSync(join(home, ".paws-accounts", account.bindingId));
    await daemon.prepareCredentials("unsafe");
    expect(readFileSync(at(stored[0]!.path), "base64")).toBe(stored[0]!.data);
  });
}, 30_000);

test("a command can't use the sign-in that another command holds", async () => {
  await withRunner(async ({ daemon, plane }) => {
    plane.commands = () => [command("check-8")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("check-8");
    plane.delivered = false;
    plane.commands = () => [command("check-9")];
    await daemon.pollCommands();
    expect(daemon.carriesCredential("check-8")).toBe(true);
    expect(daemon.carriesCredential("check-9")).toBe(false);
  });
});

test("turns of one account share its sign-in until the last one ends", async () => {
  await withRunner(async ({ daemon, at, plane }) => {
    plane.commands = () => [command("one"), command("two")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("one");
    await daemon.prepareCredentials("two");
    const credentials = at(stored[0]!.path);
    daemon.releaseCredentials("one");
    expect(existsSync(credentials)).toBe(true);

    // Why: The worker of another turn removed the file while this turn was starting.
    hold(at("."), "01J0000000000000000000EXE2");
    rmSync(credentials);
    daemon.restoreCredentials("two");
    expect(readFileSync(credentials, "base64")).toBe(stored[0]!.data);
    writeFileSync(credentials, "newer");
    daemon.restoreCredentials("two");
    expect(readFileSync(credentials, "utf8")).toBe("newer");
  });
}, 30_000);

test("another kind of sign-in replaces one that no turn uses, and never one in use", async () => {
  await withRunner(async ({ daemon, at, plane }) => {
    plane.commands = () => [command("first")];
    await daemon.pollCommands();
    await daemon.prepareCredentials("first");
    const release = hold(at("."));
    plane.version++;
    plane.files = apiKey("claude", "second");
    plane.commands = () => [command("next")];
    await daemon.pollCommands();
    await expect(daemon.prepareCredentials("next")).rejects.toThrow(SIGN_IN_RETRY);
    expect(readFileSync(at(stored[0]!.path), "base64")).toBe(stored[0]!.data);
    expect(existsSync(at(plane.files[0]!.path))).toBe(false);
    release();
    await daemon.prepareCredentials("next");
    expect(existsSync(at(stored[0]!.path))).toBe(false);
    expect(readFileSync(at(plane.files[0]!.path), "base64")).toBe(plane.files[0]!.data);
  });
});

test("duplicate and cross-profile files never reach the disk", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    const [signIn, state] = stored;
    plane.commands = () => [command("refresh-check")];
    for (const payload of [
      [state!],
      [signIn!, { path: ".codex/auth.json", data: "e30=" }],
      [signIn!, signIn!],
    ]) {
      plane.files = payload;
      await daemon.pollCommands();
      await expect(daemon.prepareCredentials("refresh-check")).rejects.toThrow(SIGN_IN_RETRY);
      expect(daemon.carriesCredential("refresh-check")).toBe(false);
      expect(runnerSleepLeftovers(home)).toEqual([]);
    }
  });
});

test("Claude OAuth accounts use the token environment and leave with the last turn", async () => {
  const { accountAgentEnv, minimalAgentEnv } = await import("../src/acp");
  const root = mkdtempSync(join(tmpdir(), "paws-oauth-"));
  const createdAt = Date.now();
  const expiresAt = createdAt + 365 * 86400000;
  const credential = { kind: "oauth_token", token: "sk-ant-oat01-test", createdAt, expiresAt };
  try {
    const credentials = runnerAgentCredentials(root);
    credentials.write(account, "claude", []);
    const stagedHome = openRunnerAccountHome(root, account, "claude");
    const active = join(stagedHome, ".paws-active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "01J0000000000000000000EXE2"),
      JSON.stringify({ scope: "0123456789abcdef" }),
    );
    const incoming = [
      {
        path: ".claude/paws-oauth.json",
        data: Buffer.from(JSON.stringify(credential)).toString("base64"),
      },
    ];
    credentials.write(account, "claude", incoming);
    const home = openRunnerAccountHome(root, account, "claude");
    expect(
      minimalAgentEnv({ ...accountHomeEnv(home), ...accountAgentEnv("claude", home) })
        .CLAUDE_CODE_OAUTH_TOKEN,
    ).toBeUndefined();
    expect(accountAgentEnv("claude", home).CLAUDE_CODE_OAUTH_TOKEN).toBe(credential.token);
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "01J0000000000000000000EXE2"),
      JSON.stringify({ scope: "0123456789abcdef" }),
    );
    const renewed = { ...credential, token: "sk-ant-oat01-renewed" };
    credentials.write(account, "claude", [
      {
        path: ".claude/paws-oauth.json",
        data: Buffer.from(JSON.stringify(renewed)).toString("base64"),
      },
    ]);
    expect(accountAgentEnv("claude", home).CLAUDE_CODE_OAUTH_TOKEN).toBe(renewed.token);
    const path = join(home, incoming[0]!.path);
    removeRunnerSignIn(home, "claude", EXECUTION);
    expect(existsSync(path)).toBe(true);
    removeRunnerSignIn(home, "claude", "01J0000000000000000000EXE2");
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!shmTmpfs)(
  "on an issue VM the sign-in stays in the tmpfs, and the VM can sleep right after the turn",
  async () => {
    await withRunner(
      async ({ daemon, home, root, at, plane }) => {
        plane.commands = () => [command("check-vm")];
        await daemon.pollCommands();
        await daemon.prepareCredentials("check-vm");
        const accountHome = openRunnerAccountHome(home, account, "claude");
        expect(runnerSleepLeftovers(home, true, home)).toEqual([
          "binding-1/.claude/.credentials.json",
        ]);
        const signIns = () =>
          plane.bodies
            .filter((body) => body.includes('"signIns"'))
            .map((body) => (JSON.parse(body) as { signIns: unknown }).signIns);
        await beat(daemon);
        expect(signIns().at(-1)).toEqual({ left: ["binding-1/.claude/.credentials.json"] });
        const disk = runnerAccountCache(root, accountHome, true)!;
        expect(disk.cache).toBe(join(root, ".paws-account-caches", account.bindingId));
        expect(accountHomeEnv(accountHome, disk)).toMatchObject({ XDG_CACHE_HOME: disk.cache });
        hold(accountHome);
        removeRunnerSignIn(accountHome, "claude", EXECUTION);
        expect(existsSync(at(stored[0]!.path))).toBe(false);
        expect(runnerSleepLeftovers(home, true, home)).toEqual([]);
        await beat(daemon);
        expect(signIns().at(-1)).toEqual({ left: [] });
        expect(plane.protocols).toContain(3);
        expect(plane.protocols).not.toContain(1);
        const kept = readdirSync(join(root, "daemon"), { recursive: true, withFileTypes: true });
        expect(kept.some((entry) => entry.isFile())).toBe(true);
        for (const entry of kept)
          if (entry.isFile())
            expect(readFileSync(join(entry.parentPath, entry.name), "latin1")).not.toContain(
              "access-one",
            );
      },
      { issueVm: true },
    );
  },
  30_000,
);

test.skipIf(onTmpfs(tmpdir()))(
  "an issue VM refuses a sign-in whose account homes are on disk",
  () => {
    const home = mkdtempSync(join(tmpdir(), "paws-issue-vm-disk-"));
    try {
      chmodSync(home, 0o700);
      expect(() => runnerAgentCredentials(home, true).write(account, "claude", stored)).toThrow(
        "Agent sign-ins on an issue VM need a tmpfs account root",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("an issue VM refuses OpenCode sign-ins on persistent storage", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-issue-vm-opencode-"));
  try {
    expect(() => runnerAgentCredentials(home, true).write(account, "opencode", stored)).toThrow(
      "OpenCode requires a tmpfs account root",
    );
    expect(existsSync(join(home, ".paws-accounts"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!shmTmpfs)(
  "the sign-in check fails closed and keeps staged sign-ins while their writer runs",
  () => {
    const agentHome = mkdtempSync("/dev/shm/paws-sleep-check-");
    try {
      expect(runnerSleepLeftovers(agentHome, true, agentHome)).toEqual([
        "account homes are not on a tmpfs",
      ]);
      const claudeFolder = join(agentHome, ".paws-accounts/binding-1/.claude");
      mkdirSync(claudeFolder, { recursive: true });
      const id = "00000000-0000-0000-0000-000000000000";
      const live = `.credentials.json.${process.pid}-${id}.tmp`;
      writeFileSync(join(claudeFolder, live), "token");
      writeFileSync(
        join(claudeFolder, `.credentials.json.${Bun.spawnSync(["true"]).pid}-${id}.tmp`),
        "t",
      );
      expect(runnerSleepLeftovers(agentHome, true, agentHome)).toEqual([
        `binding-1/.claude/${live}`,
      ]);
      rmSync(join(claudeFolder, live));
      expect(runnerSleepLeftovers(agentHome, true, agentHome)).toEqual([]);
      expect(readdirSync(claudeFolder)).toEqual([]);
      const staged = join(agentHome, EXECUTION + ".secrets");
      mkdirSync(staged);
      expect(runnerSleepLeftovers(agentHome, true, agentHome)).toEqual([
        "run secret cleanup is pending",
      ]);
      rmSync(staged, { recursive: true });
      expect(runnerSleepLeftovers(agentHome, true, agentHome)).toEqual([]);
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  },
);

const openCodeSignIns = {
  device: (access: string, expires: number) => ({
    path: ".paws/opencode-credential.json",
    data: encoded({ type: "oauth", access, refresh: "", expires }),
  }),
  "Google AI plan": (access: string, expires: number) => ({
    path: ".paws/opencode-google-ai-plan.json",
    data: encoded({ type: "oauth", access, refresh: "", expires }),
  }),
};

test.each(["device", "Google AI plan"] as const)(
  "an OpenCode %s sign-in is renewed in place, survives a restart and leaves nothing behind",
  async (kind) => {
    await withRunner(async ({ daemon, home, at, plane, restart }) => {
      const signIn = openCodeSignIns[kind];
      plane.files = [signIn("first", START + HOUR)];
      plane.commands = () => [command("opencode-run", "opencode")];
      await daemon.pollCommands();
      await daemon.prepareCredentials("opencode-run");
      const path = at(plane.files[0]!.path);
      expect(readFileSync(path, "utf8")).toContain("first");
      const release = hold(at("."));

      plane.files = [signIn("second", START + 2 * HOUR)];
      plane.version++;
      plane.now = START + HOUR - 600_000;
      daemon = restart();
      await daemon.prepareCredentials("opencode-run");
      expect(readFileSync(path, "utf8")).toContain("second");

      release();
      daemon.releaseCredentials("opencode-run");
      expect(existsSync(path)).toBe(false);
      expect(runnerSleepLeftovers(home)).toEqual([]);
    });
  },
);

test("an OpenCode account holds one kind of sign-in, apart from every other account", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-opencode-profile-"));
  try {
    const files = runnerAgentCredentials(home);
    const device = openCodeSignIns.device("device-access", 1);
    const plan = openCodeSignIns["Google AI plan"]("plan-access", 1);
    const key = {
      path: ".paws/api-key.json",
      data: encoded({ kind: "api_key", agent: "opencode", key: "router-key" }),
    };
    for (const mixed of [
      [device, plan],
      [plan, key],
      [device, key],
      [device, device],
      [device, stored[0]!],
      [{ path: "../outside.json", data: "e30=" }],
    ])
      expect(() => files.write(account, "opencode", mixed)).toThrow("Agent sign-in is unsafe");
    expect(existsSync(join(home, ".paws-accounts"))).toBe(false);

    const other = { accountId: "account-2", bindingId: "binding-2" };
    files.write(account, "opencode", [device]);
    files.write(other, "opencode", [key]);
    expect(() => files.write(account, "opencode", [plan])).toThrow("Agent sign-in is unsafe");
    const held = (binding: string, path: string) =>
      existsSync(join(home, ".paws-accounts", binding, path));
    expect(held("binding-1", device.path)).toBe(true);
    expect(held("binding-1", key.path)).toBe(false);
    expect(held("binding-2", device.path)).toBe(false);
    files.remove(account, "opencode");
    expect(held("binding-1", device.path)).toBe(false);
    expect(held("binding-2", key.path)).toBe(true);
    files.write(account, "opencode", [plan]);
    expect(held("binding-1", plan.path)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
