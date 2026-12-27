import { ownAgents } from "./plugin-sources";
import { runnerAccessFiles } from "../src/agent-auth";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountHomeEnv } from "../src/acp";
import { setJournalSink } from "../src/journal";
import { Database } from "bun:sqlite";
import { runnerSleepLeftovers } from "../src/runner-cli";
import {
  heldCredentialsLeft,
  openRunnerDaemon,
  type RunnerDaemonOptions,
} from "../src/runner-daemon";
import {
  onTmpfs,
  openRunnerAccountHome,
  returnRunnerAgentCredentials,
  runnerAccountCache,
  runnerAgentCredentials,
  writeReturnedCredentials,
} from "../src/runner-execution";
import { initializeRunnerAuthority, startRunnerListener } from "../src/runner-identity";
import {
  agentCredentialContext,
  providerAccessFiles,
  agentCredentialReturnContext,
  sealForRunner,
  signRunnerCommand,
  RunnerCredentialRefreshRequestSchema,
  rotatingRunnerCredential,
  type RunnerAgentCredentialFiles,
  type RunnerCommand,
} from "../src/runner-protocol";
import { serverIdentity } from "./local/runner-daemon";

const account = { accountId: "account-1", bindingId: "binding-1" };
const urls = { controlPlaneUrl: "https://localhost:1", runnerApiUrl: "https://localhost:2" };
const shmTmpfs = existsSync("/dev/shm") && onTmpfs("/dev/shm");
const stored = [
  {
    path: ".claude/.credentials.json",
    data: Buffer.from('{"claudeAiOauth":{"refreshToken":"r1"}}').toString("base64"),
  },
  {
    path: ".claude/.claude.json",
    data: Buffer.from('{"oauthAccount":{"id":"a"}}').toString("base64"),
  },
];

const plugin = {
  providerId: "fixture-agent",
  implementationVersion: "1.0.0",
  runnerIntegrationId: "codex" as const,
};

async function withRunner(
  run: (runner: {
    daemon: ReturnType<typeof openRunnerDaemon>;
    restart: (
      provider?: RunnerDaemonOptions["refreshAgentCredential"],
    ) => ReturnType<typeof openRunnerDaemon>;
    home: string;
    root: string;
    uploads: unknown[];
    plane: {
      beforeUpload: () => Promise<void>;
      beforeCurrent: () => Promise<void>;
      failUploads: boolean;
      receipt: string;
      commands: () => RunnerCommand[];
      runnerId: string;
      revoke: () => void;
      version: number;
      sealed: boolean;
      files: typeof stored;
      now: number;
      pulls: number;
      protocols: number[];
    };
    store?: string;
  }) => Promise<void>,
  issueVm = false,
  refresh?: {
    provider: NonNullable<RunnerDaemonOptions["refreshAgentCredential"]>;
    request(request: Request, certificate: string): Promise<Response>;
  },
  pluginBinding = false,
) {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-credentials-"));
  const memory = issueVm ? mkdtempSync("/dev/shm/paws-issue-vm-") : null;
  const home = join(memory ?? root, "agent-home");
  mkdirSync(home, { mode: 0o770 });
  const store = memory ? join(memory, "credentials") : undefined;
  if (store) mkdirSync(store, { mode: 0o700 });
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const server = await serverIdentity(join(root, "server"));
  const signingKey = generateKeyPairSync("ed25519");
  const publicKeyPem = signingKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const active = new Set<string>();
  let certificate = "";
  const uploads: unknown[] = [];
  const plane = {
    files: stored,
    now: Date.now(),
    pulls: 0,
    protocols: [] as number[],
    failUploads: false,
    receipt: "written",
    commands: (): RunnerCommand[] => [],
    runnerId: "runner-local",
    revoke: () => active.clear(),
    version: 3,
    beforeUpload: () => Promise.resolve(),
    beforeCurrent: () => Promise.resolve(),
    sealed: true,
  };
  const enrollment = createServer(server, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const issued = await authority.issue(JSON.parse(Buffer.concat(chunks).toString()).csr);
    active.add(issued.fingerprint);
    certificate = issued.pem;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        runnerId: plane.runnerId,
        workspaceId: "workspace-local",
        status: "approved",
        certificate: issued.pem,
        authority: authority.certificate,
        signingKeys: [{ keyId: "coordinator", publicKeyPem }],
      }),
    );
  });
  await new Promise<void>((resolve) => enrollment.listen(0, "127.0.0.1", resolve));
  const listener = await startRunnerListener({
    tls: { ...server, ca: authority.certificate },
    authorize: (peer) => active.has(peer.fingerprint),
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/heartbeat") {
        const sent = (await request.json()) as { accounts?: { protocol: number } };
        if (sent.accounts) plane.protocols.push(sent.accounts.protocol);
        return Response.json({ leases: [], fenced: [] });
      }
      if (path === "/v1/commands")
        return Response.json({
          commands: plane.commands().map((command) => ({
            ...signRunnerCommand({
              keyId: "coordinator",
              privateKey: signingKey.privateKey,
              command,
            }),
            credential: {
              version: plane.version,
              ...(plane.sealed
                ? {
                    sealed: sealForRunner(
                      certificate,
                      JSON.stringify(plane.files),
                      agentCredentialContext(command.id, account.accountId, plane.version),
                    ),
                  }
                : {}),
            },
          })),
        });
      if (path.endsWith("/ack")) return Response.json({ ok: true });
      if (refresh && path === "/v1/agent-credentials/refresh")
        return refresh.request(request, certificate);
      if (path === "/v1/agent-credentials/current") {
        plane.pulls++;
        const response = Response.json({
          version: plane.version,
          sealed: sealForRunner(
            certificate,
            JSON.stringify(plane.files),
            agentCredentialContext("current", account.accountId, plane.version),
          ),
        });
        await plane.beforeCurrent();
        return response;
      }
      if (path === "/v1/agent-credentials") {
        if (plane.failUploads) return Response.json({ error: "busy" }, { status: 503 });
        uploads.push(await request.json());
        await plane.beforeUpload();
        return Response.json({ result: plane.receipt });
      }
      return Response.json({ error: "unknown" }, { status: 404 });
    },
  });
  const address = enrollment.address();
  if (!address || typeof address === "string") throw new Error("Enrollment has no port");
  const open = (provider = refresh?.provider) =>
    openRunnerDaemon({
      root: join(root, "daemon"),
      controlPlaneUrl: `https://localhost:${address.port}`,
      runnerApiUrl: `https://localhost:${listener.port}`,
      serverCa: server.cert,
      agentCredentials: runnerAgentCredentials(home, undefined, issueVm),
      refreshAgentCredential: provider,
      accountBindings: () =>
        pluginBinding
          ? [{ bindingId: account.bindingId, agent: plugin.providerId, provider: plugin }]
          : [{ bindingId: account.bindingId, agent: "claude" }],
      ...(store ? { credentialStore: store, memorySignIns: () => onTmpfs(home) } : {}),
      now: () => Math.max(plane.now, Date.now()),
    });
  let daemon = open();
  const restart = (provider?: RunnerDaemonOptions["refreshAgentCredential"]) => {
    daemon.close();
    daemon = open(provider);
    return daemon;
  };
  try {
    await daemon.enroll("credential-proof", "t".repeat(43));
    await run({ daemon, restart, home, root, uploads, plane, ...(store ? { store } : {}) });
  } finally {
    daemon.close();
    await listener.stop();
    enrollment.close();
    rmSync(root, { recursive: true, force: true });
    if (memory) rmSync(memory, { recursive: true, force: true });
  }
}

const token = (value: string) =>
  Buffer.from(`{"claudeAiOauth":{"refreshToken":"${value}"}}`).toString("base64");

const EXECUTION = "01J0000000000000000000EXE1";

function agentTurn(daemon: ReturnType<typeof openRunnerDaemon>, home: string, commandId: string) {
  let returned: Buffer | null = null;
  returnRunnerAgentCredentials(
    join(home, ".paws-accounts", account.bindingId),
    "claude",
    EXECUTION,
    (files) => {
      returned = Buffer.from(
        sealForRunner(
          daemon.credentialRecipient(),
          JSON.stringify(files),
          agentCredentialReturnContext(EXECUTION),
        ),
      );
    },
  );
  expect(String(returned)).not.toContain("refreshToken");
  daemon.returnCredentials(commandId, EXECUTION, returned);
}

async function sync(daemon: ReturnType<typeof openRunnerDaemon>) {
  await daemon.heartbeat(undefined, undefined, undefined, []);
  await daemon.credentialSync();
}

const sent = (uploads: unknown[]) =>
  (uploads as { version: number; files: { data: string }[] }[]).map(({ version, files }) => [
    version,
    files[0]!.data,
  ]);

const command = (id: string, type: "login_check"): RunnerCommand => ({
  id,
  type,
  runnerId: "runner-local",
  workspaceId: "workspace-local",
  issuedAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  agent: "claude",
  account,
});

test.each(["claude", "codex", "opencode"] as const)(
  "%s never sends a key back after replacement, tampering or restart",
  async (agent) => {
    await withRunner(async ({ daemon, home, uploads, plane, restart }) => {
      const check = (id: string) => ({ ...command(id, "login_check"), agent });
      const path = ".paws/api-key.json";
      const key = (value: string) => [
        {
          path,
          data: Buffer.from(JSON.stringify({ kind: "api_key", agent, key: value })).toString(
            "base64",
          ),
        },
      ];
      plane.files = key("old");
      plane.commands = () => [check("old-command")];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      const dir = openRunnerAccountHome(home, account, agent);
      const stage = () =>
        returnRunnerAgentCredentials(dir, agent, EXECUTION, (files) =>
          writeReturnedCredentials(
            dir,
            EXECUTION,
            sealForRunner(
              daemon.credentialRecipient(),
              JSON.stringify(files),
              agentCredentialReturnContext(EXECUTION),
            ),
          ),
        );
      stage();
      plane.version++;
      plane.files = key("current");
      plane.commands = () => [check("new-command")];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      daemon = restart();
      daemon.returnCredentials("old-command", EXECUTION, null);
      await sync(daemon);
      expect(uploads).toHaveLength(0);
      expect(existsSync(join(dir, ".paws-returned", EXECUTION))).toBe(false);
      rmSync(join(dir, path));
      daemon.restoreCredentials("new-command");
      expect(readFileSync(join(dir, path)).toString("base64") === plane.files[0]!.data).toBe(true);
      writeFileSync(join(dir, path), "changed");
      stage();
      daemon.returnCredentials("new-command", EXECUTION, null);
      await sync(daemon);
      expect(uploads).toHaveLength(0);
      expect(daemon.carriesCredential("new-command")).toBe(false);
    });
  },
);

test.each(["claude", "codex", "legacy"] as const)(
  "%s rejects a delayed credential return across newer deliveries and a restart",
  async (kind) => {
    const agent = kind === "legacy" ? "claude" : kind;
    await withRunner(async ({ daemon, home, uploads, plane, restart, root }) => {
      const path = agent === "claude" ? ".claude/.credentials.json" : ".codex/auth.json";
      const deliver = async (id: string) => {
        plane.files = [{ path, data: Buffer.from(JSON.stringify({ id })).toString("base64") }];
        plane.commands = () => [{ ...command(id, "login_check"), agent }];
        expect((await daemon.pollCommands()).rejected).toEqual([]);
        plane.version++;
      };
      await deliver("original");
      await daemon.acknowledgeCommand("original");
      const dir = openRunnerAccountHome(home, account, agent);
      const file = join(dir, path);
      writeFileSync(file, JSON.stringify({ id: "renewal" }));
      returnRunnerAgentCredentials(dir, agent, EXECUTION, (files) =>
        writeReturnedCredentials(
          dir,
          EXECUTION,
          sealForRunner(
            daemon.credentialRecipient(),
            JSON.stringify(files),
            agentCredentialReturnContext(EXECUTION),
          ),
        ),
      );
      if (kind === "legacy") {
        const db = new Database(join(root, "daemon", "commands.db"));
        db.run("DELETE FROM pending_command WHERE id = 'original'");
        db.run("DELETE FROM command_receipt WHERE id = 'original'");
        db.close();
      }
      await deliver("replacement");
      await deliver("latest");
      const before = plane.now;
      plane.now += 2 * 86400000;
      expect(await daemon.pruneRetired()).toBe(kind === "legacy" ? 0 : 1);
      plane.now = before;
      daemon = restart();
      daemon.returnCredentials("original", EXECUTION, null);
      await sync(daemon);
      expect(uploads).toHaveLength(0);
      expect(existsSync(join(dir, ".paws-returned", EXECUTION))).toBe(false);
      expect(daemon.carriesCredential("original")).toBe(false);
      rmSync(file);
      daemon.restoreCredentials("latest");
      expect(readFileSync(file).toString("base64") === plane.files[0]!.data).toBe(true);
      writeFileSync(file, JSON.stringify({ id: "valid-renewal" }));
      let result: Buffer | null = null;
      returnRunnerAgentCredentials(dir, agent, EXECUTION, (files) => {
        result = Buffer.from(
          sealForRunner(
            daemon.credentialRecipient(),
            JSON.stringify(files),
            agentCredentialReturnContext(EXECUTION),
          ),
        );
      });
      daemon.returnCredentials("latest", EXECUTION, result);
      await sync(daemon);
      expect(sent(uploads).map(([version]) => version)).toEqual([6]);
    });
  },
);

test("a late renewal from the same delivery cannot restore an older sign-in", async () => {
  await withRunner(async ({ daemon, plane, uploads, home }) => {
    const path = stored[0]!.path;
    const files = (expiresAt: number) => [
      {
        path,
        data: Buffer.from(
          JSON.stringify({ claudeAiOauth: { expiresAt, refreshToken: "fixture" } }),
        ).toString("base64"),
      },
    ];
    plane.files = files(100);
    plane.commands = () => ["first", "second", "pending"].map((id) => command(id, "login_check"));
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const finish = (id: string, expiry: number) => {
      const sealed = sealForRunner(
        daemon.credentialRecipient(),
        JSON.stringify(files(expiry)),
        agentCredentialReturnContext(EXECUTION),
      );
      daemon.returnCredentials(id, EXECUTION, Buffer.from(sealed));
    };
    finish("second", 300);
    await sync(daemon);
    daemon.restoreCredentials("pending");
    finish("first", 200);
    await sync(daemon);
    expect(uploads).toHaveLength(1);
    const file = join(openRunnerAccountHome(home, account, "claude"), path);
    rmSync(file);
    daemon.restoreCredentials("pending");
    expect(readFileSync(file).toString("base64") === files(300)[0]!.data).toBe(true);
  });
});
test("a delayed access-only renewal cannot replace a newer sign-in on disk or after restart", async () => {
  await withRunner(async ({ daemon, home, plane, restart }) => {
    const path = ".claude/.credentials.json";
    const grant = (duration: number) => [
      {
        path,
        data: Buffer.from(
          JSON.stringify({
            claudeAiOauth: {
              accessToken: crypto.randomUUID(),
              refreshToken: null,
              expiresAt: plane.now + duration,
            },
          }),
        ).toString("base64"),
      },
    ];
    plane.files = grant(60_000);
    plane.commands = () => [command("expiring", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const file = join(openRunnerAccountHome(home, account, "claude"), path);
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    plane.beforeCurrent = () => {
      asked.resolve();
      return release.promise;
    };
    plane.files = grant(3_600_000);
    plane.version++;
    const inflight = sync(daemon);
    try {
      await asked.promise;
      plane.files = grant(7_200_000);
      plane.version++;
      plane.commands = () => [command("replacement", "login_check")];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
    } finally {
      release.resolve();
      await inflight;
    }
    const current = () => readFileSync(file).toString("base64") === plane.files[0]!.data;
    expect(current()).toBe(true);
    rmSync(file);
    daemon = restart();
    daemon.restoreCredentials("replacement");
    expect(current()).toBe(true);
  });
});

test("a delayed upload acknowledgement cannot reset the version of a new sign-in", async () => {
  await withRunner(async ({ daemon, home, plane, uploads }) => {
    const first = command("before", "login_check");
    plane.commands = () => [first];
    await daemon.pollCommands();
    const file = join(openRunnerAccountHome(home, account, "claude"), stored[0]!.path);
    writeFileSync(file, JSON.stringify({ id: "renewed" }));
    agentTurn(daemon, home, first.id);
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    plane.beforeUpload = () => {
      asked.resolve();
      return release.promise;
    };
    const inflight = sync(daemon);
    try {
      await asked.promise;
      plane.version = 9;
      plane.files = [{ path: stored[0]!.path, data: Buffer.from("{}").toString("base64") }];
      plane.commands = () => [command("after", "login_check")];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
    } finally {
      release.resolve();
      await inflight;
    }
    writeFileSync(file, JSON.stringify({ id: "replacement-renewed" }));
    agentTurn(daemon, home, "after");
    await sync(daemon);
    expect(sent(uploads).map(([version]) => version)).toEqual([4, 10]);
  });
});
test("a stored sign-in is written for the run, an agent-owned 0600 refresh reaches Paws at version + 1, and the tokens leave the disk", async () => {
  await withRunner(async ({ daemon, home, uploads, plane }) => {
    plane.commands = () => [command("check-1", "login_check")];
    const polled = await daemon.pollCommands();
    expect(polled.rejected).toEqual([]);
    expect(polled.commands.map(({ id }) => id)).toEqual(["check-1"]);
    expect(daemon.carriesCredential("check-1")).toBe(true);

    const accountHome = openRunnerAccountHome(home, account, "claude");
    const credentials = join(accountHome, ".claude/.credentials.json");
    const state = join(accountHome, ".claude/.claude.json");
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r1"}}');
    expect(statSync(credentials).mode & 0o777).toBe(0o660);
    expect(statSync(credentials).gid).toBe(process.getgid!());
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ oauthAccount: { id: "a" } });

    rmSync(credentials);
    writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r2"}}', { mode: 0o600 });
    writeFileSync(
      state,
      JSON.stringify({ oauthAccount: { id: "a" }, hasCompletedOnboarding: true }),
    );
    agentTurn(daemon, home, "check-1");
    expect(existsSync(credentials)).toBe(false);
    expect(JSON.parse(readFileSync(state, "utf8")).hasCompletedOnboarding).toBe(true);

    plane.failUploads = true;
    await sync(daemon);
    expect(uploads).toEqual([]);

    plane.failUploads = false;
    plane.receipt = "stale_version";
    await sync(daemon);
    expect(sent(uploads)).toEqual([[4, token("r2")]]);

    plane.receipt = "written";
    await sync(daemon);
    expect(uploads.at(-1)).toEqual({
      accountId: account.accountId,
      version: 4,
      files: [{ path: ".claude/.credentials.json", data: token("r2") }, stored[1]],
    });

    await daemon.acknowledgeCommand("check-1");
    await sync(daemon);
    expect(uploads).toHaveLength(2);
    expect(daemon.carriesCredential("check-1")).toBe(false);
    expect(JSON.parse(readFileSync(state, "utf8")).hasCompletedOnboarding).toBe(true);
  });
}, 30_000);

test("plugin sign-in stays sealed until preparation, refetches after restart and rotates during work", async () => {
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
    async ({ daemon, restart, plane, home, uploads }) => {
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
      daemon.returnCredentials(run.id, EXECUTION, null);
      await sync(daemon);
      expect(existsSync(path)).toBe(false);
      expect(uploads).toEqual([]);
    },
    false,
    {
      async provider() {
        throw Error("Must never call a vendor");
      },
      async request(request, certificate) {
        const { commandId, accountId, afterVersion } = RunnerCredentialRefreshRequestSchema.parse(
          await request.json(),
        );
        calls.push(afterVersion);
        if (calls.length === 1) return Response.json({ state: "wait" });
        if (fault)
          return Response.json(
            {
              error: fault === 409 ? "Plugin agent sign-in unavailable. Sign in again." : "private",
            },
            { status: fault },
          );
        const version = calls.length > 4 ? 3 : calls.length + 2;
        return Response.json({
          state: "ready",
          version,
          sealed: sealForRunner(
            certificate,
            JSON.stringify(tokenFiles(afterVersion === undefined ? "recovered" : "rotated", at)),
            agentCredentialContext(commandId, accountId, version),
          ),
        });
      },
    },
    true,
  );
}, 30000);

test("the runner installs access-only credentials and refetches once after an uncertain rotation", async () => {
  const calls: string[] = [];
  const access = (accessToken: string, expiresAt: number) => [
    {
      ...stored[0]!,
      data: Buffer.from(
        JSON.stringify({
          claudeAiOauth: { accessToken, expiresAt, refreshToken: "fake" },
        }),
      ).toString("base64"),
    },
    stored[1]!,
  ];
  const started = Date.now();
  const fresh = access("fresh", started + 125_000);
  const renewed = access("renewed", started + 3_600_000);
  await withRunner(
    async ({ daemon, home, uploads, plane }) => {
      const run = command("refresh-command", "login_check");
      plane.commands = () => [run];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      plane.commands = () => [];
      const path = join(home, ".paws-accounts", account.bindingId, ".claude/.credentials.json");
      expect(existsSync(path)).toBe(false);
      await daemon.prepareCredentials(run.id);
      expect(JSON.parse(readFileSync(path, "utf8")).claudeAiOauth.refreshToken).toBeNull();
      plane.now = started + 70_000;
      await sync(daemon);
      expect(JSON.parse(readFileSync(path, "utf8")).claudeAiOauth).toMatchObject({
        accessToken: "renewed",
        refreshToken: null,
      });
      expect(calls).toEqual(["lease", "provider", "refetch", "renew"]);
      await daemon.prepareCredentials(run.id);
      expect(calls.at(-1)).toBe("late");
      expect(JSON.parse(readFileSync(path, "utf8")).claudeAiOauth).toMatchObject({
        accessToken: "renewed",
        refreshToken: null,
      });
      daemon.returnCredentials(run.id, EXECUTION, null);
      await sync(daemon);
      expect(uploads).toEqual([]);
      expect(existsSync(path)).toBe(false);
    },
    false,
    {
      async provider() {
        calls.push("provider");
        throw new Error("Rotated by an earlier holder");
      },
      async request(request, certificate) {
        const { commandId, accountId, afterVersion } = RunnerCredentialRefreshRequestSchema.parse(
          await request.json(),
        );
        const reply = (version: number, files: RunnerAgentCredentialFiles) => ({
          version,
          sealed: sealForRunner(
            certificate,
            JSON.stringify(files),
            agentCredentialContext(commandId, accountId, version),
          ),
        });
        if (!calls.length) {
          calls.push("lease");
          return Response.json({
            state: "refresh",
            leaseId: "00000000-0000-4000-8000-000000000001",
            ...reply(3, stored),
          });
        }
        if (calls.includes("renew")) {
          calls.push("late");
          return Response.json({
            state: "ready",
            ...reply(4, rotatingRunnerCredential(fresh)!.accessFiles()),
          });
        }
        const renewing = afterVersion === undefined;
        calls.push(renewing ? "renew" : "refetch");
        if (!renewing) expect(afterVersion).toBe(3);
        return Response.json({
          state: "ready",
          ...reply(
            renewing ? 5 : 4,
            rotatingRunnerCredential(renewing ? renewed : fresh)!.accessFiles(),
          ),
        });
      },
    },
  );
});

test("re-enrolling forgets the sign-ins sealed for the retired identity", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.commands = () => [command("check-20", "login_check")];
    await daemon.pollCommands();
    const credentials = join(home, ".paws-accounts/binding-1/.claude/.credentials.json");
    expect(existsSync(credentials)).toBe(true);
    plane.revoke();
    plane.runnerId = "runner-next";
    rmSync(credentials);
    mkdirSync(join(credentials, "held"), { recursive: true });
    await expect(daemon.enroll("credential-proof", "t".repeat(43))).rejects.toThrow();
    expect(daemon.carriesCredential("check-20")).toBe(true);
    rmSync(credentials, { recursive: true });
    writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r1"}}');
    await daemon.enroll("credential-proof", "t".repeat(43));
    expect(daemon.carriesCredential("check-20")).toBe(false);
    expect(existsSync(credentials)).toBe(false);
    plane.commands = () => [{ ...command("check-21", "login_check"), runnerId: "runner-next" }];
    const polled = await daemon.pollCommands();
    expect(polled.rejected).toEqual([]);
    expect(polled.commands.map(({ id }) => id)).toEqual(["check-21"]);
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r1"}}');
  });
}, 30_000);

test("a returned sign-in for a different profile never reaches the account", async () => {
  await withRunner(async ({ daemon, home, uploads, plane }) => {
    plane.commands = () => [command("other-profile", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const dir = openRunnerAccountHome(home, account, "claude");
    const files = [{ path: ".codex/auth.json", data: Buffer.from("{}").toString("base64") }];
    const sealed = sealForRunner(
      daemon.credentialRecipient(),
      JSON.stringify(files),
      agentCredentialReturnContext(EXECUTION),
    );
    writeReturnedCredentials(dir, EXECUTION, sealed);
    daemon.returnCredentials("other-profile", EXECUTION, null);
    await daemon.acknowledgeCommand("other-profile");
    await sync(daemon);
    expect(uploads).toHaveLength(0);
  });
});

const accessOnly = () =>
  JSON.stringify({
    claudeAiOauth: { accessToken: "fixture", refreshToken: null, expiresAt: Date.now() + 60000 },
  });

function returnedFiles(daemon: ReturnType<typeof openRunnerDaemon>, files: typeof stored) {
  const context = agentCredentialReturnContext(EXECUTION);
  return sealForRunner(daemon.credentialRecipient(), JSON.stringify(files), context);
}

test.each(["late", "replaced"])(
  "an unverified return pauses only its binding across restart until %s",
  async (mode) => {
    await withRunner(async ({ daemon, restart, plane, home }) => {
      plane.commands = () => ["lost-return", "waiting"].map((id) => command(id, "login_check"));
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      daemon.returnCredentials("lost-return", EXECUTION, null);
      await daemon.acknowledgeCommand("lost-return");
      await sync(daemon);
      daemon = restart();
      plane.commands = () => [command("hold-retry", "login_check")];
      expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
      const dir = openRunnerAccountHome(home, account, "claude");
      expect(existsSync(join(dir, stored[0]!.path))).toBe(false);
      if (mode === "late") {
        writeReturnedCredentials(dir, EXECUTION, returnedFiles(daemon, stored));
        await sync(daemon);
      } else plane.version++;
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      if (mode === "replaced") await expect(daemon.prepareCredentials("waiting")).rejects.toThrow();
    });
  },
  30000,
);

test.each([true, false])(
  "lease upgrade preserves a legacy return, paused %s",
  async (paused) => {
    await withRunner(async ({ daemon, plane, restart, uploads }) => {
      plane.commands = () => [command("upgrade", "login_check")];
      await daemon.pollCommands();
      if (paused) daemon.returnCredentials("upgrade", EXECUTION, null);
      await daemon.acknowledgeCommand("upgrade");
      daemon = restart(async () => {
        throw new Error("Not ready to refresh");
      });
      await sync(daemon);
      if (paused) {
        plane.commands = () => [command("after-upgrade", "login_check")];
        plane.sealed = false;
        const { commands } = await daemon.pollCommands();
        expect(commands.map((c) => c.id)).not.toContain("after-upgrade");
        plane.sealed = true;
        plane.commands = () => [command("next-upgrade", "login_check")];
        expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
      }
      const files = [{ ...stored[0]!, data: token("synthetic-upgrade") }];
      const renewed = returnedFiles(daemon, files);
      daemon.returnCredentials("upgrade", EXECUTION, Buffer.from(renewed));
      await sync(daemon);
      expect(uploads).toHaveLength(1);
    });
  },
  30000,
);

test("a pre-upgrade access-only return needs no upload or hold", async () => {
  await withRunner(async ({ daemon, plane, home, restart, uploads }) => {
    plane.commands = () => [command("before", "login_check")];
    await daemon.pollCommands();
    const file = join(openRunnerAccountHome(home, account, "claude"), stored[0]!.path);
    writeFileSync(file, accessOnly());
    expect(runnerAgentCredentials(home).leased!(account, "claude")).toBe(true);
    daemon = restart(async () => {
      throw new Error("Unexpected refresh");
    });
    agentTurn(daemon, home, "before");
    await sync(daemon);
    plane.commands = () => [command("after", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    expect(uploads).toHaveLength(0);
  });
}, 30000);

test("a failed renewal upload blocks new turns until confirmed by Paws", async () => {
  await withRunner(async ({ daemon, home, plane, restart }) => {
    plane.commands = () => [command("return-upload", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const file = join(openRunnerAccountHome(home, account, "claude"), stored[0]!.path);
    writeFileSync(file, JSON.stringify({ claudeAiOauth: { refreshToken: "synthetic-change" } }));
    agentTurn(daemon, home, "return-upload");
    plane.failUploads = true;
    await sync(daemon);
    daemon = restart();
    const data = Buffer.from(accessOnly()).toString("base64");
    plane.files = [{ ...stored[0]!, data }];
    plane.commands = () => [command("after-upload", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    expect(daemon.pendingCommands().some((c) => c.id === "after-upload")).toBe(false);
    expect(existsSync(file)).toBe(false);
    await sync(daemon);
    expect(existsSync(file)).toBe(false);
    await expect(daemon.prepareCredentials("after-upload")).rejects.toThrow();
    daemon.returnCredentials("after-upload", EXECUTION, null);
    plane.failUploads = false;
    await sync(daemon);
    plane.version++;
    plane.commands = () => [command("confirmed", "login_check")];
    expect((await daemon.pollCommands()).commands.some((c) => c.id === "confirmed")).toBe(true);
    await daemon.prepareCredentials("confirmed");
  });
}, 30000);

test.each(["worker", "upload", "sibling", "delayed", "queued"])(
  "VM reboot with an unconfirmed %s",
  async (stage) => {
    const sibling = stage === "sibling";
    await withRunner(async ({ daemon, plane, home, restart, store }) => {
      const commands = [command("before-reboot", "login_check")];
      if (sibling) commands.push(command("unresolved", "login_check"));
      plane.commands = () => commands;
      await daemon.pollCommands();
      const file = join(openRunnerAccountHome(home, account, "claude"), stored[0]!.path);
      writeFileSync(file, JSON.stringify({ claudeAiOauth: { refreshToken: "fixture-reboot" } }));
      if (stage === "delayed") {
        plane.version--;
        plane.commands = () => [command("older", "login_check")];
        expect((await daemon.pollCommands()).rejected).toEqual([]);
        plane.version++;
        const sealed = returnedFiles(daemon, stored);
        daemon.returnCredentials("before-reboot", EXECUTION, Buffer.from(sealed));
      } else if (stage !== "worker") agentTurn(daemon, home, "before-reboot");
      if (sibling) daemon.returnCredentials("unresolved", EXECUTION, null);
      if (stage === "queued")
        plane.beforeUpload = async () => {
          plane.commands = () => [command("queued", "login_check")];
          await daemon.pollCommands();
        };
      plane.failUploads = !(sibling || stage === "queued");
      await sync(daemon);
      if (!plane.failUploads) plane.version++;
      daemon.close();
      rmSync(store!, { recursive: true });
      mkdirSync(store!, { mode: 0o700 });
      daemon = restart();
      plane.commands = () => [command("after-reboot", "login_check")];
      expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
      plane.version++;
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      if (stage === "queued") await expect(daemon.prepareCredentials("queued")).rejects.toThrow();
    }, true);
  },
  30000,
);

test("a second renewal cannot settle another turn's unverified account return", async () => {
  await withRunner(async ({ daemon, plane, restart, uploads }) => {
    const device = (id: string, at: number) => [
      {
        path: ".codex/auth.json",
        data: Buffer.from(
          JSON.stringify({
            tokens: { account_id: id, access_token: String(at), refresh_token: "fixture" },
            last_refresh: new Date(at * 1000).toISOString(),
          }),
        ).toString("base64"),
      },
    ];
    const request = (id: string) => ({ ...command(id, "login_check"), agent: "codex" as const });
    plane.files = device("original", 100);
    plane.commands = () => [request("one"), request("two")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const send = (id: string, values: typeof stored) => {
      const sealed = returnedFiles(daemon, values);
      daemon.returnCredentials(id, EXECUTION, Buffer.from(sealed));
    };
    send("one", device("original", 200));
    daemon.returnCredentials("two", EXECUTION, null);
    await sync(daemon);
    expect(uploads).toHaveLength(1);
    daemon = restart();
    plane.version++;
    plane.commands = () => [request("three")];
    for (const wrong of [
      device("different", 300),
      device("", 300),
      [{ path: ".paws/api-key.json", data: Buffer.from("{}").toString("base64") }],
      [{ path: ".codex/auth.json", data: Buffer.from("{}").toString("base64") }],
    ]) {
      send("two", wrong);
      expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
    }
    send("two", device("original", 150));
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    expect(uploads).toHaveLength(1);
  });
}, 30000);

test("a missing credentials result keeps the stored version and the runner's copy still leaves", async () => {
  await withRunner(async ({ daemon, home, uploads, plane }) => {
    plane.commands = () => [command("check-2", "login_check")];
    await daemon.pollCommands();
    daemon.returnCredentials("check-2", EXECUTION, null);
    await daemon.acknowledgeCommand("check-2");
    await sync(daemon);
    expect(uploads).toEqual([]);
    expect(existsSync(join(home, ".paws-accounts/binding-1/.claude/.credentials.json"))).toBe(
      false,
    );
  });
}, 30_000);

test("a command whose sign-in can't be written is refused and accepted when it comes again", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.commands = () => [command("check-3", "login_check")];
    rmSync(home, { recursive: true });
    expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
    mkdirSync(home, { mode: 0o770 });
    const polled = await daemon.pollCommands();
    expect(polled.rejected).toEqual([]);
    expect(polled.commands.map(({ id }) => id)).toEqual(["check-3"]);
    expect(existsSync(join(home, ".paws-accounts/binding-1/.claude/.credentials.json"))).toBe(true);
  });
}, 30_000);

test("a sign-in the runner can't write is journaled once an hour for its binding", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    const issued = command("check-4", "login_check");
    plane.commands = () => [{ ...issued, expiresAt: issued.issuedAt + 7_200_000 }];
    mkdirSync(join(home, ".paws-accounts/binding-1"), { recursive: true });
    chmodSync(join(home, ".paws-accounts/binding-1"), 0o777);
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      for (let poll = 0; poll < 3; poll++)
        expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
      const logged = () => lines.filter((line) => line.includes("daemon.receiveCredential"));
      expect(logged()).toHaveLength(1);
      expect(logged()[0]).toContain("open to other users");
      plane.now = Date.now() + 3_600_000;
      await daemon.pollCommands();
      expect(logged()).toHaveLength(2);
    } finally {
      restore();
    }
  });
}, 30_000);

test("an upload whose answer was lost is sent again unchanged, and the next command gets the newest refresh", async () => {
  await withRunner(async ({ daemon, home, root, uploads, plane }) => {
    const issued = command("check-4", "login_check");
    plane.commands = () => [{ ...issued, expiresAt: issued.issuedAt + 7_200_000 }];
    await daemon.pollCommands();
    const credentials = join(
      openRunnerAccountHome(home, account, "claude"),
      ".claude/.credentials.json",
    );
    writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r2"}}');
    agentTurn(daemon, home, "check-4");
    plane.receipt = "busy";
    await sync(daemon);
    plane.commands = () => [command("check-5", "login_check")];
    await daemon.pollCommands();
    expect(existsSync(credentials)).toBe(false);
    plane.receipt = "written";
    await sync(daemon);
    daemon.restoreCredentials("check-5");
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r2"}}');
    writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r3"}}');
    agentTurn(daemon, home, "check-5");
    plane.receipt = "written";
    await sync(daemon);
    expect(sent(uploads)).toEqual([
      [4, token("r2")],
      [4, token("r2")],
      [5, token("r3")],
    ]);
    expect(existsSync(credentials)).toBe(false);
    const held = ["commands.db", "commands.db-wal"]
      .map((name) => join(root, "daemon", name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path).toString("latin1"))
      .join("");
    for (const secret of ["r1", "r2", "r3"])
      for (const text of ["refreshToken", token(secret).slice(8, -4)])
        expect(held).not.toContain(text);
  });
}, 30_000);

test("an unchanged sign-in the agent removed is written again for the next command", async () => {
  await withRunner(async ({ daemon, home, uploads, plane }) => {
    plane.commands = () => [command("check-6", "login_check")];
    await daemon.pollCommands();
    const credentials = join(home, ".paws-accounts/binding-1/.claude/.credentials.json");
    agentTurn(daemon, home, "check-6");
    expect(existsSync(credentials)).toBe(false);
    plane.commands = () => [command("check-7", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r1"}}');
    await sync(daemon);
    expect(uploads).toEqual([]);
  });
}, 30_000);

test("a command without a sealed sign-in cannot use another command's held sign-in", async () => {
  await withRunner(async ({ daemon, plane }) => {
    plane.commands = () => [command("check-8", "login_check")];
    await daemon.pollCommands();
    expect(daemon.carriesCredential("check-8")).toBe(true);
    plane.sealed = false;
    plane.commands = () => [command("check-9", "login_check")];
    const { commands } = await daemon.pollCommands();
    expect(commands.map(({ id }) => id)).toContain("check-9");
    expect(daemon.carriesCredential("check-9")).toBe(false);
  });
});

test("a queued command gets the sign-in back after another command's turn removed it", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.commands = () => [command("check-8", "login_check"), command("check-9", "login_check")];
    await daemon.pollCommands();
    const credentials = join(home, ".paws-accounts/binding-1/.claude/.credentials.json");
    agentTurn(daemon, home, "check-9");
    expect(existsSync(credentials)).toBe(false);
    daemon.restoreCredentials("check-8");
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r1"}}');
  });
}, 30_000);

test("a sign-in another worker removed during its cleanup is written back while that worker still holds the account", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.commands = () => [command("check-10", "login_check")];
    await daemon.pollCommands();
    const accountHome = join(home, ".paws-accounts", account.bindingId);
    const credentials = join(accountHome, ".claude/.credentials.json");
    mkdirSync(join(accountHome, ".paws-active"), { recursive: true });
    writeFileSync(
      join(accountHome, ".paws-active", "01J0000000000000000000EXE2"),
      JSON.stringify({ scope: "0123456789abcdef" }),
    );
    rmSync(credentials);
    daemon.restoreCredentials("check-10");
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r1"}}');
    writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r9"}}');
    daemon.restoreCredentials("check-10");
    expect(readFileSync(credentials, "utf8")).toBe('{"claudeAiOauth":{"refreshToken":"r9"}}');
  });
}, 30_000);

test("central Codex credentials are access-only, replaced ten minutes before expiry, and never uploaded", async () => {
  await withRunner(async ({ daemon, home, uploads, plane }) => {
    const expiry = plane.now + 3_600_000;
    const credential = (exp: number) =>
      runnerAccessFiles(
        ownAgents(),
        "codex",
        JSON.stringify([
          {
            path: ".codex/auth.json",
            data: Buffer.from(
              JSON.stringify({
                auth_mode: "chatgpt",
                tokens: {
                  access_token: `e30.${Buffer.from(JSON.stringify({ exp: exp / 1000 })).toString("base64url")}.sig`,
                  id_token: "id",
                  refresh_token: "secret",
                  account_id: "account",
                },
                last_refresh: new Date(plane.now).toISOString(),
              }),
            ).toString("base64"),
          },
        ]),
      );
    plane.files = credential(expiry);
    const run = {
      ...command("codex-run", "login_check"),
      agent: "codex" as const,
      expiresAt: expiry + 3_600_000,
    };
    plane.commands = () => [run];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const path = join(home, ".paws-accounts", account.bindingId, ".codex/auth.json");
    expect(JSON.parse(readFileSync(path, "utf8")).tokens.refresh_token).toBe("");
    plane.files = credential(expiry + 3_600_000);
    plane.version++;
    plane.now = expiry - 600_001;
    await sync(daemon);
    expect(plane.pulls).toBe(0);
    plane.now++;
    await sync(daemon);
    expect(plane.pulls).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(Buffer.from(plane.files[0]!.data, "base64").toString());
    daemon.returnCredentials(run.id, EXECUTION, null);
    await sync(daemon);
    expect(uploads).toEqual([]);
  });
});

test("Claude OAuth accounts use the token environment and never return refreshed credentials", async () => {
  const { accountAgentEnv, minimalAgentEnv } = await import("../src/acp");
  const { claudeTokenHealth } = await import("../src/runner-protocol");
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
    let returned = false;
    returnRunnerAgentCredentials(home, "claude", "execution", () => {
      returned = true;
    });
    expect(returned).toBe(false);
    expect(claudeTokenHealth(expiresAt, expiresAt - 14 * 86400000)).toBe("expiring");
    expect(claudeTokenHealth(expiresAt, expiresAt - 14 * 86400000 - 1)).toBe("healthy");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!shmTmpfs)(
  "on an issue VM the sign-in stays in the tmpfs, its refresh reaches Paws and nothing is left after the turn",
  async () => {
    await withRunner(async ({ daemon, home, root, uploads, plane, store }) => {
      plane.commands = () => [command("check-vm", "login_check")];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      const credentials = join(
        openRunnerAccountHome(home, account, "claude"),
        ".claude/.credentials.json",
      );
      expect(readFileSync(credentials, "utf8")).toContain("r1");
      expect(heldCredentialsLeft(store!)).toBe(1);
      expect(runnerSleepLeftovers(home, store!)).toEqual([
        "binding-1/.claude/.credentials.json",
        "1 held or pending sign-in uploads",
      ]);

      rmSync(credentials);
      writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"r2"}}', { mode: 0o600 });
      const accountHome = join(home, ".paws-accounts", account.bindingId);
      const disk = runnerAccountCache(root, accountHome, true)!;
      expect(disk.cache).toBe(join(root, ".paws-account-caches", account.bindingId));
      expect(accountHomeEnv(accountHome, disk)).toMatchObject({ XDG_CACHE_HOME: disk.cache });
      returnRunnerAgentCredentials(accountHome, "claude", EXECUTION, (files) =>
        writeReturnedCredentials(
          accountHome,
          EXECUTION,
          sealForRunner(
            daemon.credentialRecipient(),
            JSON.stringify(files),
            agentCredentialReturnContext(EXECUTION),
          ),
        ),
      );
      expect(existsSync(credentials)).toBe(false);
      const returned = join(accountHome, ".paws-returned", EXECUTION);
      expect(existsSync(returned)).toBe(true);
      expect(runnerSleepLeftovers(home, store!)).toContain(`binding-1/.paws-returned/${EXECUTION}`);
      const envelope = readFileSync(returned);
      rmSync(returned);
      mkdirSync(returned);
      daemon.returnCredentials("check-vm", EXECUTION, null);
      expect(existsSync(returned)).toBe(true);
      rmSync(returned, { recursive: true });
      writeFileSync(returned, envelope);
      daemon.returnCredentials("check-vm", EXECUTION, null);
      expect(existsSync(returned)).toBe(false);
      expect(runnerSleepLeftovers(home, store!)).toEqual(["1 held or pending sign-in uploads"]);
      await daemon.acknowledgeCommand("check-vm");
      await sync(daemon);
      expect(sent(uploads)).toEqual([[4, token("r2")]]);
      await sync(daemon);
      expect(heldCredentialsLeft(store!)).toBe(0);
      expect(runnerSleepLeftovers(home, store!)).toEqual([]);
      expect(plane.protocols).toContain(3);
      expect(plane.protocols).not.toContain(1);
      expect(readFileSync(join(store!, "credentials.db"), "latin1")).not.toMatch(
        /[A-Za-z0-9_-]{100}/,
      );
    }, true);
  },
  30_000,
);

test.skipIf(onTmpfs(tmpdir()))(
  "an issue VM refuses a sign-in whose account homes are on disk",
  () => {
    const home = mkdtempSync(join(tmpdir(), "paws-issue-vm-disk-"));
    try {
      chmodSync(home, 0o770);
      expect(() =>
        runnerAgentCredentials(home, undefined, true).write(account, "claude", stored),
      ).toThrow("Agent sign-ins on an issue VM need a tmpfs account root");
      expect(() =>
        openRunnerDaemon({ root: join(home, "daemon"), ...urls, credentialStore: home }),
      ).toThrow("Runner credential store must be a private tmpfs folder.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(!shmTmpfs)(
  "an issue VM store resumes an interrupted scrub of commands.db while its marker exists",
  () => {
    const root = mkdtempSync(join(tmpdir(), "paws-runner-scrub-"));
    const store = mkdtempSync("/dev/shm/paws-issue-vm-store-");
    const options = { root: join(root, "daemon"), ...urls };
    try {
      chmodSync(store, 0o700);
      openRunnerDaemon(options).close();
      const path = join(options.root, "commands.db");
      const disk = new Database(path);
      disk.run(
        "INSERT INTO agent_credential (binding_id, account_id, agent, version, digest, commands, files) VALUES ('b', 'a', 'claude', 1, 'd', '[]', ?)",
        ["sealed-held-sign-in".repeat(20)],
      );
      disk.run("DROP TABLE agent_credential");
      disk.close();
      writeFileSync(`${path}.scrubbing`, "");
      openRunnerDaemon({ ...options, credentialStore: store }).close();
      expect(existsSync(`${path}.scrubbing`)).toBe(false);
      for (const suffix of ["", "-wal"])
        if (existsSync(`${path}${suffix}`))
          expect(readFileSync(`${path}${suffix}`, "latin1")).not.toContain("sealed-held-sign-in");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(store, { recursive: true, force: true });
    }
  },
);

test("an issue VM refuses OpenCode sign-ins on persistent storage", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-issue-vm-opencode-"));
  try {
    expect(() =>
      runnerAgentCredentials(home, undefined, true).write(account, "opencode", stored),
    ).toThrow("OpenCode requires a tmpfs account root");
    expect(existsSync(join(home, ".paws-accounts"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!shmTmpfs)(
  "sleep-check fails closed and keeps staged sign-ins while their writer runs",
  () => {
    const agentHome = mkdtempSync("/dev/shm/paws-sleep-check-");
    try {
      const store = join(agentHome, "store");
      expect(runnerSleepLeftovers(agentHome, store, true)).toEqual([
        "runner credential store is not ready",
        "account homes are not on a tmpfs",
      ]);
      const claude = join(agentHome, ".paws-accounts/binding-1/.claude");
      mkdirSync(claude, { recursive: true });
      const id = "00000000-0000-0000-0000-000000000000";
      const live = `.credentials.json.${process.pid}-${id}.tmp`;
      writeFileSync(join(claude, live), "token");
      writeFileSync(
        join(claude, `.credentials.json.${Bun.spawnSync(["true"]).pid}-${id}.tmp`),
        "t",
      );
      mkdirSync(store, { mode: 0o700 });
      const held = new Database(join(store, "credentials.db"));
      held.run("CREATE TABLE agent_credential (a)");
      held.close();
      expect(runnerSleepLeftovers(agentHome, store, true)).toEqual([`binding-1/.claude/${live}`]);
      rmSync(join(claude, live));
      expect(runnerSleepLeftovers(agentHome, store, true)).toEqual([]);
      expect(readdirSync(claude)).toEqual([]);
      const staged = join(agentHome, EXECUTION + ".secrets");
      mkdirSync(staged);
      expect(runnerSleepLeftovers(agentHome, store, true, agentHome)).toEqual([
        "run secret cleanup is pending",
      ]);
      rmSync(staged, { recursive: true });
      expect(runnerSleepLeftovers(agentHome, store, true, agentHome)).toEqual([]);
    } finally {
      rmSync(agentHome, { recursive: true, force: true });
    }
  },
);

test.each([true, false])(
  "a rejected replacement preserves the pending renewal with stored binding %s",
  async (known) => {
    await withRunner(async ({ daemon, home, plane }) => {
      if (known) {
        plane.commands = () => [command("current-check", "login_check")];
        await daemon.pollCommands();
      } else runnerAgentCredentials(home).write(account, "claude", stored);
      const dir = openRunnerAccountHome(home, account, "claude");
      writeReturnedCredentials(dir, EXECUTION, "pending");
      plane.version++;
      plane.commands = () => [command("next-check", "login_check")];
      const original = join(dir, ".claude/.credentials.json");
      const before = readFileSync(original);
      const replacement = { path: ".claude/.credentials.json", data: "e30=" };
      for (const path of [".codex/auth.json", replacement.path, ".paws/api-key.json"]) {
        plane.files = [replacement, { path, data: "e30=" }];
        expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
        expect(readFileSync(original).equals(before)).toBe(true);
      }
      expect(readFileSync(join(dir, ".paws-returned", EXECUTION), "utf8")).toBe("pending");
    });
  },
);

test("a busy binding defers a new key until the prior execution releases it", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    const path = ".paws/api-key.json";
    const encoded = (key: string) => JSON.stringify({ agent: "claude", kind: "api_key", key });
    const key = (value: string) => [{ path, data: Buffer.from(encoded(value)).toString("base64") }];
    plane.files = key("first");
    plane.commands = () => [command("current-key", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const dir = openRunnerAccountHome(home, account, "claude");
    const active = join(dir, ".paws-active");
    mkdirSync(active, { recursive: true });
    const hold = join(active, EXECUTION);
    writeFileSync(hold, JSON.stringify({ scope: "0123456789abcdef" }));
    plane.version++;
    plane.files = key("second");
    plane.commands = () => [command("replace-key", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
    expect(readFileSync(join(dir, path), "utf8")).toBe(encoded("first"));
    rmSync(hold);
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    expect(readFileSync(join(dir, path), "utf8")).toBe(encoded("second"));
  });
});

test("a redirected home cannot abort the credential poll", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    runnerAgentCredentials(home).write(account, "claude", []);
    const target = join(openRunnerAccountHome(home, account, "claude"), ".claude");
    rmSync(target, { recursive: true });
    symlinkSync(home, target);
    plane.commands = () => [command("unsafe-check", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
  });
});

test("a busy binding admits a concurrent command using the identical access grant", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    const data = Buffer.from(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "synthetic",
          refreshToken: null,
          expiresAt: plane.now + 3600000,
        },
      }),
    ).toString("base64");
    plane.files = [{ path: ".claude/.credentials.json", data }];
    plane.commands = () => [command("access-one", "login_check")];
    expect((await daemon.pollCommands()).rejected).toEqual([]);
    const active = join(openRunnerAccountHome(home, account, "claude"), ".paws-active");
    mkdirSync(active, { recursive: true });
    writeFileSync(join(active, EXECUTION), JSON.stringify({ scope: "0123456789abcdef" }));
    plane.commands = () => [command("access-two", "login_check")];
    const result = await daemon.pollCommands();
    expect(result.rejected).toEqual([]);
    expect(result.commands.map((c) => c.id)).toContain("access-two");
  });
});

test("the sealed refresh path rejects duplicate and cross-profile files before accepting work", async () => {
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected refresh");
  };
  await withRunner(
    async ({ daemon, plane }) => {
      const login = command("sealed-check", "login_check");
      plane.commands = () => [login];
      for (const payload of [
        [],
        [stored[1]!],
        [stored[0]!, { path: ".codex/auth.json", data: "e30=" }],
        [stored[0]!, stored[0]!],
      ]) {
        plane.files = payload;
        const result = await daemon.pollCommands();
        expect(result.rejected).toEqual(["account_unavailable"]);
        expect(result.commands).toHaveLength(0);
        expect(daemon.carriesCredential(login.id)).toBe(false);
      }
    },
    false,
    { provider: unexpected, request: unexpected },
  );
});

test("a refused newer sign-in leaves the live binding and pending renewal intact", async () => {
  await withRunner(async ({ daemon, home, plane }) => {
    plane.commands = () => [command("current-check", "login_check")];
    await daemon.pollCommands();
    const dir = openRunnerAccountHome(home, account, "claude");
    writeReturnedCredentials(dir, EXECUTION, "pending");
    plane.version++;
    plane.commands = () => [command("next-check", "login_check")];
    plane.files = [{ path: ".claude/paws-oauth.json", data: "e30=" }];
    expect((await daemon.pollCommands()).rejected).toEqual(["account_unavailable"]);
    expect(existsSync(join(dir, ".claude/.credentials.json"))).toBe(true);
    expect(readFileSync(join(dir, ".paws-returned", EXECUTION), "utf8")).toBe("pending");
  });
});

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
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
    await withRunner(async ({ daemon, home, uploads, plane, restart }) => {
      const signIn = openCodeSignIns[kind];
      const expiry = plane.now + 3_600_000;
      plane.files = [signIn("first", expiry)];
      const check = {
        ...command("opencode-run", "login_check"),
        agent: "opencode" as const,
        expiresAt: expiry + 3_600_000,
      };
      plane.commands = () => [check];
      expect((await daemon.pollCommands()).rejected).toEqual([]);
      const dir = openRunnerAccountHome(home, account, "opencode");
      const path = join(dir, plane.files[0]!.path);
      expect(readFileSync(path, "utf8")).toContain("first");

      plane.files = [signIn("second", expiry + 3_600_000)];
      plane.version++;
      plane.now = expiry - 600_000;
      daemon = restart();
      await sync(daemon);
      expect(readFileSync(path, "utf8")).toContain("second");

      daemon.returnCredentials(check.id, EXECUTION, null);
      plane.commands = () => [];
      plane.now = check.expiresAt + 1;
      await sync(daemon);
      expect(uploads).toEqual([]);
      expect(existsSync(path)).toBe(false);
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
