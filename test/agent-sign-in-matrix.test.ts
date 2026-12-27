import { ownAgent, ownAgents } from "./plugin-sources";
import { runnerAgentSignInRefusal, runnerAgentSignIns } from "../src/agent-auth";
const modes = (agent: string) =>
  agent === "grok" ? (["central", "api_key"] as const) : runnerAgentSignIns(ownAgent(agent));
import { SUPPORTED_AGENTS } from "../src/core";
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountAgentEnv } from "../src/acp";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  bindAgentAccountSteps,
  createAgentAccountSteps,
  orderAgentAccountsSteps,
  recordRunnerAccountCapabilitySteps,
  writeAgentAuthSteps,
} from "../src/db";
import {
  openRunnerAccountHome,
  onTmpfs,
  returnRunnerAgentCredentials,
  runnerAgentCredentials,
  runnerSignInsLeft,
} from "../src/runner-execution";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { resolveRunnerAccountSteps } from "../src/runner-placement";
import {
  agentCredentialContext,
  openForRunner,
  RUNNER_AGENT_CREDENTIAL_FILES,
  RUNNER_CODING_AGENTS,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RunnerAgentCredentialFilesSchema,
  RunnerCommandSchema,
  runnerAccountAgentUnsupported,
  runnerCommandAccount,
  signRunnerCommand,
  verifyRunnerCommand,
  type RunnerAccountCapability,
  type RunnerAgentSignIn,
  type RunnerCodingAgent,
  type RunnerCommand,
  type RunnerInstalledAgent,
  type SignedRunnerCommand,
} from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { describePglite, seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";
import { launchOf, packaged } from "./agent-package";
import { seedRunner } from "./runner-rows";

const NOW = 1_800_000_000_000;
const REFRESH = "refresh-secret-never-leaves";
const ACCESS = "access-token-for-the-turn";
const encode = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
const jwt = `e30.${Buffer.from(JSON.stringify({ exp: NOW / 1000 + 3600 })).toString("base64url")}.${ACCESS}`;
const apiKey = (agent: RunnerCodingAgent) => [
  { path: ".paws/api-key.json", data: encode({ kind: "api_key", agent, key: ACCESS }) },
];
const codexAuth = encode({
  auth_mode: "chatgpt",
  tokens: { access_token: jwt, id_token: "id", refresh_token: REFRESH, account_id: "a" },
});
const grokAuth = encode({ key: ACCESS, refresh_token: REFRESH, user_id: "u", email: "e@x.io" });
const opencodeAuth = encode({ type: "oauth", access: ACCESS, refresh: REFRESH, expires: NOW });

const SIGN_INS: Record<
  RunnerCodingAgent,
  Partial<Record<RunnerAgentSignIn, { path: string; data: string }[]>>
> = {
  claude: {
    oauth_token: [
      {
        path: ".claude/paws-oauth.json",
        data: encode({
          kind: "oauth_token",
          token: `sk-ant-oat01-${ACCESS}`,
          createdAt: NOW,
          expiresAt: NOW + 86_400_000,
        }),
      },
    ],
    api_key: apiKey("claude"),
  },
  codex: {
    central: [{ path: ".codex/auth.json", data: codexAuth }],
    api_key: apiKey("codex"),
  },
  grok: {
    central: [{ path: ".grok/auth.json", data: grokAuth }],
    api_key: apiKey("grok"),
  },
  opencode: {
    central: [{ path: ".paws/opencode-credential.json", data: opencodeAuth }],
    api_key: apiKey("opencode"),
  },
};

const repository = { id: "acme/app", baseSha: "a".repeat(40) };
const work = (agent: RunnerCodingAgent) => ({
  runId: "run",
  itemId: "item",
  generation: 1,
  repository,
  profile: { agent, model: null },
  prompt: "Do the work.",
});
const helper =
  (purpose: string, extra: Record<string, unknown> = {}) =>
  (agent: RunnerCodingAgent) => ({
    type: "helper",
    sessionId: "session",
    sessionGeneration: 1,
    purpose,
    profile: { agent, model: null },
    prompt: "Help with this.",
    ...extra,
  });
const LAUNCH_PATHS: Record<
  string,
  (agent: RunnerCodingAgent) => Record<string, unknown> & { type: string }
> = {
  run: (agent) => ({ type: "run", ...work(agent) }),
  review: (agent) => ({ type: "review", ...work(agent) }),
  task: (agent) => ({
    type: "task",
    ...work(agent),
    sessionId: "session",
    sessionGeneration: 1,
    taskModeGeneration: 1,
    purpose: "answer",
  }),
  "helper classify": helper("classify"),
  "helper select_repository": helper("select_repository"),
  "helper finding_groups": helper("finding_groups"),
  "helper conversation": helper("conversation", {
    conversation: { itemId: "item", runId: "run", resumeSessionId: "session" },
  }),
  "helper repository_summary": helper("repository_summary", {
    summary: { repository: "acme/app" },
  }),
  "helper consult": helper("consult", { repositories: ["acme/app"] }),
  "probe collection probe_distill": helper("probe_distill"),
  "probe collection probe_write": helper("probe_write", {
    probe: { repository: "acme/app", path: ".agents/probes/no-raw-sql.ts" },
  }),
  probe: (agent) => ({ type: "probe", profile: { agent, model: null } }),
  login_check: (agent) => ({ type: "login_check", agent }),
};
const ACCOUNT_CHECKS = (path: string) =>
  path === "review"
    ? ({ purpose: "work", role: "reviewer" } as const)
    : path === "run" || path === "task"
      ? ({ purpose: "work" } as const)
      : ({ purpose: "helper" } as const);

const launchPaths = [
  ...RunnerCommandSchema.options
    .filter((option) => "account" in option.shape)
    .flatMap((option) =>
      "purpose" in option.shape && option.shape.type.value === "helper"
        ? option.shape.purpose.options.map((purpose: string) =>
            purpose.startsWith("probe_") ? `probe collection ${purpose}` : `helper ${purpose}`,
          )
        : [option.shape.type.value],
    ),
];

test("the matrix names every agent, sign-in and command type that carries an account", () => {
  expect(Object.keys(SIGN_INS).sort()).toEqual([...RUNNER_CODING_AGENTS].sort());
  for (const agent of RUNNER_CODING_AGENTS) {
    expect(runnerAccountAgentUnsupported(agent)).toBeNull();
    expect(Object.keys(SIGN_INS[agent]).sort()).toEqual([...modes(agent)].sort());
    for (const mode of modes(agent))
      for (const file of SIGN_INS[agent][mode]!)
        expect(RUNNER_AGENT_CREDENTIAL_FILES[agent]).toContain(file.path);
  }
  expect(Object.keys(LAUNCH_PATHS).sort()).toEqual(launchPaths.toSorted());
  expect(runnerAgentSignInRefusal(ownAgent("claude"), "central")).toBe(
    "Claude accounts can't sign in with a browser sign-in. Use a setup token or an API key.",
  );
});

const open: PgliteTestDb[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describePglite((connect) => {
  test("every agent and sign-in reaches the turn through every command type and leaves after it", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    const root = mkdtempSync(join(tmpdir(), "paws-sign-in-matrix-"));
    dirs.push(root);
    const authority = await initializeRunnerAuthority(join(root, "issuer"));
    const key = await createRunnerKey(root);
    const issued = await authority.issue(key.csr);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "acme", linearOrganizationId: "acme", name: "acme", createdAt: 0 }),
    );
    await seedRunner(db, "runner", { lastSeenAt: NOW });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCertificate).values({
        fingerprint: issued.fingerprint,
        serial: issued.serial,
        runnerId: "runner",
        pem: issued.pem,
        notBefore: 0,
        notAfter: NOW * 2,
        acceptedUntil: NOW * 2,
      }),
    );
    const secretsDir = join(root, "secrets");
    const signing = generateKeyPairSync("ed25519");
    const host = createRunnerWork({
      store: db,
      keyId: "coordinator",
      privateKey: signing.privateKey,
      eventKey: randomBytes(32),
      secretsDir,
      now: () => NOW,
      agents: ownAgents(),
    });
    const privateKey = readFileSync(key.keyPath, "utf8");
    const cells: {
      agent: RunnerCodingAgent;
      mode: RunnerAgentSignIn;
      accountId: string;
      bindingId: string;
    }[] = [];
    for (const agent of SUPPORTED_AGENTS)
      for (const mode of modes(agent)) {
        const { id } = await db.transaction((q) =>
          createAgentAccountSteps(q, {
            ownerUserId: "owner",
            workspaceId: "acme",
            agent,
            label: `${agent} ${mode}`,
            now: NOW,
          }),
        );
        await db.transaction(function* (q) {
          yield* writeAgentCredentialSteps(q, secretsDir, {
            accountId: id,
            runnerId: null,
            version: 1,
            blob: JSON.stringify(SIGN_INS[agent][mode]),
            now: NOW,
          });
          if (mode === "central")
            yield* writeAgentAuthSteps(q, id, JSON.stringify({ state: "signed-in" }));
        });
        const binding = await db.transaction((q) =>
          bindAgentAccountSteps(q, {
            workspaceId: "acme",
            userId: "owner",
            accountId: id,
            runnerId: "runner",
            now: NOW,
          }),
        );
        cells.push({ agent, mode, accountId: id, bindingId: binding.id });
      }

    const resolve = (path: string, agent: RunnerCodingAgent, bindingId?: string) =>
      db.run((q) =>
        resolveRunnerAccountSteps(q, { id: "runner" }, "acme", {
          agent,
          model: null,
          at: NOW,
          ...ACCOUNT_CHECKS(path),
          ...(bindingId ? { bindingId } : {}),
        }),
      );
    const report = (bindings: { bindingId: string; agent: RunnerCodingAgent }[]) =>
      db.run((q) =>
        recordRunnerAccountCapabilitySteps(
          q,
          "runner",
          { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings },
          NOW,
        ),
      );
    await report([]);
    for (const path of launchPaths)
      for (const { agent, mode, accountId, bindingId } of cells) {
        const fit = await resolve(path, agent, bindingId);
        expect(fit, `${path} ${agent} ${mode}`).toEqual({
          account: { accountId, bindingId, named: true },
          low: false,
        });
      }
    await report(cells.map(({ bindingId, agent }) => ({ bindingId, agent })));

    const claudeAccounts = cells.filter((cell) => cell.agent === "claude");
    const ids = claudeAccounts.map(({ accountId }) => accountId);
    for (const order of [ids, ids.toReversed()]) {
      await db.transaction((q) =>
        orderAgentAccountsSteps(q, { workspaceId: "acme", agent: "claude", ids: order, now: NOW }),
      );
      expect(await resolve("run", "claude")).toMatchObject({ account: { accountId: order[0] } });
    }

    const trustedKeys = new Map([["coordinator", signing.publicKey]]);
    const verify = (
      envelope: SignedRunnerCommand,
      installedPrograms: RunnerInstalledAgent[] = [],
      providerBindings: RunnerAccountCapability["bindings"] = [],
    ) =>
      verifyRunnerCommand(envelope, {
        installedPrograms,
        providerBindings,
        trustedKeys,
        runnerId: "runner",
        workspaceId: "acme",
        now: NOW,
        accountBindings: new Set<string>(),
        claimCommand: () => true,
      });
    const sign = (command: Record<string, unknown>): SignedRunnerCommand =>
      signRunnerCommand({
        keyId: "coordinator",
        privateKey: signing.privateKey,
        command: command as unknown as RunnerCommand,
      });

    const pending: SignedRunnerCommand[] = [];
    for (const [row, path] of launchPaths.entries())
      for (const { agent, mode, accountId, bindingId } of cells) {
        const cell = `${path} ${agent} ${mode}`;
        const picked = await resolve(path, agent);
        if ("reason" in picked) throw new Error(`${cell}: ${picked.reason}`);
        expect(cells.find((entry) => entry.bindingId === picked.account.bindingId)?.agent).toBe(
          agent,
        );
        const fit = await resolve(path, agent, bindingId);
        if ("reason" in fit) throw new Error(`${cell}: ${fit.reason}`);
        const account = { accountId: fit.account.accountId, bindingId: fit.account.bindingId };
        expect(account, cell).toEqual({ accountId, bindingId });
        const unsigned = {
          id: `cmd${row}-${accountId}`,
          runnerId: "runner",
          workspaceId: "acme",
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          ...LAUNCH_PATHS[path]!(agent),
        };
        const command = { ...unsigned, account };
        const envelope = sign(command);
        const named = runnerCommandAccount(command as unknown as RunnerCommand);
        expect(named, cell).toEqual({ account, agent });
        expect(verify(envelope), cell).toEqual({ ok: false, reason: "account_unavailable" });
        if (!path.startsWith("probe collection")) {
          const [bare] = await host.attachCredentials("runner", [sign(unsigned)]);
          expect(bare?.credential, cell).toBeUndefined();
        }

        if (row === 1 && mode === "api_key")
          await db.transaction((q) =>
            writeAgentAuthSteps(q, accountId, JSON.stringify({ state: "signed-in", version: 0 })),
          );
        const [sent] = await host.attachCredentials("runner", [envelope]);
        expect(sent?.credential?.sealed, cell).toBeDefined();
        if (mode === "api_key" && (agent === "claude" || agent === "codex")) pending.push(envelope);
        const delivered = RunnerAgentCredentialFilesSchema.parse(
          JSON.parse(
            openForRunner(
              privateKey,
              sent!.credential!.sealed!,
              agentCredentialContext(command.id, accountId, sent!.credential!.version),
            ),
          ),
        );
        if (path === "run") {
          const program = packaged(agent, agent === "opencode" ? ["acp"] : []);
          const fromPackage = {
            ...command,
            id: `${command.id}-package`,
            provider: launchOf(program),
          };
          const [packageRun] = await host.attachCredentials("runner", [sign(fromPackage)]);
          const { sealed, version } = packageRun!.credential!;
          const context = agentCredentialContext(fromPackage.id, accountId, version);
          expect(JSON.parse(openForRunner(privateKey, sealed!, context)), cell).toEqual(delivered);
          const pin = { agent, version: program.version, implementation: program.implementation };
          const current = { ...pin, status: "current" as const, target: program.id };
          expect(verify(packageRun!, [current]).ok, cell).toBe(true);
          expect(verify(sign(fromPackage), [current]), cell).toEqual({
            ok: false,
            reason: "account_unavailable",
          });
          const provider = {
            ...launchOf(program),
            program: undefined,
            settingsSnapshotId: undefined,
          };
          const held = [{ bindingId, agent, provider: JSON.parse(JSON.stringify(provider)) }];
          expect(verify(packageRun!, [current], held), cell).toEqual({
            ok: false,
            reason: "unknown_agent",
          });
        }
        const text = delivered.map((file) => Buffer.from(file.data, "base64").toString()).join();
        expect(text, cell).toContain(ACCESS);
        if (mode === "central") expect(text, cell).not.toContain(REFRESH);
        for (const other of cells.filter((entry) => entry.accountId !== accountId).slice(0, 1))
          expect(() =>
            openForRunner(
              privateKey,
              sent!.credential!.sealed!,
              agentCredentialContext(command.id, other.accountId, sent!.credential!.version),
            ),
          ).toThrow();

        const agentHome = join(root, "agents", `${row}-${agent}-${mode}`);
        expect(() => runnerAgentCredentials(agentHome).write(account, agent, delivered)).toThrow();
        expect(existsSync(agentHome), cell).toBe(false);
        mkdirSync(join(agentHome, ".paws-accounts", account.bindingId), {
          recursive: true,
          mode: 0o770,
        });
        chmodSync(agentHome, 0o770);
        chmodSync(join(agentHome, ".paws-accounts", account.bindingId), 0o777);
        expect(() => runnerAgentCredentials(agentHome).write(account, agent, delivered)).toThrow(
          "open to other users",
        );
        rmSync(join(agentHome, ".paws-accounts"), { recursive: true });
        const store = runnerAgentCredentials(agentHome);
        store.write(account, agent, delivered);
        const home = openRunnerAccountHome(agentHome, account, agent);
        for (const file of delivered)
          expect(existsSync(join(home, file.path)), `${cell} ${file.path}`).toBe(true);
        const env = accountAgentEnv(agent, home);
        if (mode === "api_key") expect(Object.values(env), cell).toEqual([ACCESS]);
        else if (mode === "oauth_token")
          expect(env, cell).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${ACCESS}` });
        else expect(env, cell).toEqual({});

        const returned: string[] = [];
        returnRunnerAgentCredentials(home, agent, "01J0000000000000000000EXE1", (files) =>
          returned.push(...files.map((file) => Buffer.from(file.data, "base64").toString())),
        );
        if (mode === "central") expect(returned.join(), cell).not.toContain(REFRESH);
        store.remove(account, agent);
        expect(runnerSignInsLeft(agentHome), cell).toEqual([]);
        if (row === 0 && existsSync("/dev/shm") && onTmpfs("/dev/shm")) {
          const vmHome = mkdtempSync("/dev/shm/paws-sign-in-matrix-");
          dirs.push(vmHome);
          chmodSync(vmHome, 0o770);
          const vmStore = runnerAgentCredentials(vmHome, undefined, true);
          {
            vmStore.write(account, agent, delivered);
            const bindingHome = openRunnerAccountHome(vmHome, account, agent);
            for (const file of delivered)
              expect(existsSync(join(bindingHome, file.path)), cell).toBe(true);
          }
        }
      }
    for (const { agent, mode, accountId } of cells) {
      if (mode !== "api_key" || (agent !== "claude" && agent !== "codex")) continue;
      expect(
        await db.transaction((q) =>
          writeAgentCredentialSteps(q, secretsDir, {
            accountId,
            runnerId: null,
            version: 2,
            now: NOW,
            blob: JSON.stringify(apiKey(agent)),
            auth: "api_key",
            signInMethod: "openrouter",
            modelPin: "vendor/test:free",
          }),
        ),
      ).toBe("written");
    }
    expect(pending).toHaveLength(2 * launchPaths.length);
    expect(await host.attachCredentials("runner", pending)).toEqual([]);
  }, 60_000);
});
