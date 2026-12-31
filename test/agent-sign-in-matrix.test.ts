import { agentRunner, runnerAgentRules, signInFiles } from "../src/plugins";
import { ownAgent, ownAgents } from "./plugin-sources";
import { runnerAgentSignInRefusal, runnerAgentSignIns } from "../src/agent-auth";
// Why: Every agent also takes a key, but that belongs to an inference provider and not to the agent.
const modes = (agent: string) => [...runnerAgentSignIns(ownAgent(agent)), "api_key" as const];
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountAgentEnv } from "../src/acp";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  bindAgentAccountSteps,
  createAgentAccountSteps,
  recordRunnerAccountCapabilitySteps,
  writeAgentAuthSteps,
  type Q,
} from "../src/db";
import {
  openRunnerAccountHome,
  onTmpfs,
  removeRunnerSignIn,
  runnerAgentCredentials,
  runnerSignInsLeft,
} from "../src/runner-execution";
import { resolveRunnerAccountSteps } from "../src/runner-placement";
import {
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RunnerAgentCredentialFilesSchema,
  RunnerCommandSchema,
  runnerCommandAccount,
  runnerCommandEnvelope,
  checkRunnerCommand,
  type RunnerAgentSignIn,
  type RunnerCommand,
  type RunnerCommandEnvelope,
} from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { describePglite, seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";
import { launchOf, packaged } from "./agent-package";
import { seedRunner } from "./runner-rows";

const AGENTS = ["claude", "codex", "opencode"] as const;
type Agent = (typeof AGENTS)[number];
const NOW = 1_800_000_000_000;
const REFRESH = "refresh-secret-never-leaves";
const ACCESS = "access-token-for-the-turn";
const encode = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
const jwt = `e30.${Buffer.from(JSON.stringify({ exp: NOW / 1000 + 3600 })).toString("base64url")}.${ACCESS}`;
const apiKey = (agent: Agent) => [
  { path: ".paws/api-key.json", data: encode({ kind: "api_key", agent, key: ACCESS }) },
];
const codexAuth = encode({
  auth_mode: "chatgpt",
  tokens: { access_token: jwt, id_token: "id", refresh_token: REFRESH, account_id: "a" },
});
const opencodeAuth = encode({
  type: "oauth",
  access: ACCESS,
  refresh: REFRESH,
  expires: NOW + 3_600_000,
});

const SIGN_INS: Record<
  Agent,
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
  opencode: {
    central: [{ path: ".paws/opencode-credential.json", data: opencodeAuth }],
    api_key: apiKey("opencode"),
  },
};

const repository = { id: "acme/app", baseSha: "a".repeat(40) };
const work = (agent: Agent) => ({
  runId: "run",
  itemId: "item",
  generation: 1,
  repository,
  profile: { agent, model: null },
  prompt: "Do the work.",
});
const helper =
  (purpose: string, extra: Record<string, unknown> = {}) =>
  (agent: Agent) => ({
    type: "helper",
    sessionId: "session",
    sessionGeneration: 1,
    purpose,
    profile: { agent, model: null },
    prompt: "Help with this.",
    ...extra,
  });
const LAUNCH_PATHS: Record<string, (agent: Agent) => Record<string, unknown> & { type: string }> = {
  run: (agent) => ({ type: "run", ...work(agent) }),
  review: (agent) => ({ type: "review", ...work(agent) }),
  "helper classify": helper("classify"),
  "helper select_repository": helper("select_repository"),
  "helper conversation": helper("conversation", {
    conversation: { itemId: "item", runId: "run", resumeSessionId: "session" },
  }),
  "helper look": (agent) => ({
    type: "helper",
    purpose: "look",
    profile: { agent, model: null },
    prompt: "Look at this.",
    look: {
      repository: "acme/app",
      commit: "a".repeat(40),
      minutes: 20,
      answer: { type: "object", properties: {} },
    },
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
  expect(Object.keys(SIGN_INS).sort()).toEqual([...AGENTS].sort());
  for (const agent of AGENTS) {
    expect(Object.keys(SIGN_INS[agent]).sort()).toEqual([...modes(agent)].sort());
    for (const mode of modes(agent))
      for (const file of SIGN_INS[agent][mode]!)
        expect(signInFiles(agentRunner(agent))).toContain(file.path);
  }
  expect(Object.keys(LAUNCH_PATHS).sort()).toEqual(launchPaths.toSorted());
  expect(runnerAgentSignInRefusal(ownAgent("claude"), "central")).toBe(
    "Claude accounts can't sign in with a browser sign-in. Use a setup token.",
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
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "acme", linearOrganizationId: "acme", name: "acme", createdAt: 0 }),
    );
    await seedRunner(db, "runner", { lastSeenAt: NOW });
    const secretsDir = join(root, "secrets");
    const host = createRunnerWork({
      store: db,
      eventKey: randomBytes(32),
      secretsDir,
      now: () => NOW,
      agents: ownAgents(),
    });
    const cells: {
      agent: Agent;
      mode: RunnerAgentSignIn;
      accountId: string;
      bindingId: string;
    }[] = [];
    for (const agent of AGENTS)
      for (const mode of modes(agent)) {
        const { id } = await db.transaction((q) =>
          createAgentAccountSteps(q, {
            ownerUserId: "owner",
            workspaceId: "acme",
            agent,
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
            signInMethod: mode === "central" ? "device" : undefined,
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

    const resolve = (path: string, agent: Agent, bindingId?: string) =>
      db.run((q) =>
        resolveRunnerAccountSteps(q, { id: "runner" }, "acme", {
          agent,
          provider: undefined,
          model: null,
          at: NOW,
          ...ACCOUNT_CHECKS(path),
          ...(bindingId ? { bindingId } : {}),
        }),
      );
    const report = (bindings: { bindingId: string; agent: Agent }[]) =>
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
      await seed(
        db,
        ...order.map(
          (id, index) => (q: Q) =>
            q.orm
              .update(q.t.agentAccount)
              .set({ createdAt: NOW + index })
              .where(eq(q.t.agentAccount.id, id)),
        ),
      );
      expect(await resolve("run", "claude")).toMatchObject({ account: { accountId: order[0] } });
    }

    const verify = (envelope: RunnerCommandEnvelope) =>
      checkRunnerCommand(envelope, {
        agentRules: runnerAgentRules,
        runnerId: "runner",
        workspaceId: "acme",
        now: NOW,
        accountBindings: new Set<string>(),
        claimCommand: () => true,
      });
    const sign = (command: Record<string, unknown>): RunnerCommandEnvelope =>
      runnerCommandEnvelope(command as unknown as RunnerCommand);

    const pending: RunnerCommandEnvelope[] = [];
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
        if (!path.startsWith("probe collection") && path !== "helper look") {
          const [bare] = await host.attachCredentials("runner", [sign(unsigned)]);
          expect(bare?.credential, cell).toBeUndefined();
        }

        if (row === 1 && mode === "api_key")
          await db.transaction((q) =>
            writeAgentAuthSteps(q, accountId, JSON.stringify({ state: "signed-in", version: 0 })),
          );
        const [sent] = await host.attachCredentials("runner", [envelope]);
        expect(sent?.credential?.files, cell).toBeDefined();
        if (mode === "api_key" && (agent === "claude" || agent === "codex")) pending.push(envelope);
        const delivered = RunnerAgentCredentialFilesSchema.parse(sent!.credential!.files);
        if (path === "run") {
          // Invariant: A job names one of Paws' own agents by its id alone. The runner starts the program that it installed.
          const provider = launchOf(packaged(agent));
          const launch = sign(RunnerCommandSchema.parse({ ...command, provider }));
          expect(verify({ ...launch, credential: sent!.credential }), cell).toEqual({
            ok: false,
            reason: "unknown_agent",
          });
        }
        const text = delivered.map((file) => Buffer.from(file.data, "base64").toString()).join();
        expect(text, cell).toContain(ACCESS);
        if (mode === "central") expect(text, cell).not.toContain(REFRESH);

        const agentHome = join(root, "agents", `${row}-${agent}-${mode}`);
        expect(() => runnerAgentCredentials(agentHome).write(account, agent, delivered)).toThrow();
        expect(existsSync(agentHome), cell).toBe(false);
        mkdirSync(join(agentHome, ".paws-accounts"), { recursive: true, mode: 0o700 });
        symlinkSync(root, join(agentHome, ".paws-accounts", account.bindingId));
        expect(() => runnerAgentCredentials(agentHome).write(account, agent, delivered)).toThrow(
          "private directory",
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

        removeRunnerSignIn(home, agent, "01J0000000000000000000EXE1");
        expect(runnerSignInsLeft(agentHome), cell).toEqual([]);
        store.write(account, agent, delivered);
        store.remove(account, agent);
        expect(runnerSignInsLeft(agentHome), cell).toEqual([]);
        if (row === 0 && existsSync("/dev/shm") && onTmpfs("/dev/shm")) {
          const vmHome = mkdtempSync("/dev/shm/paws-sign-in-matrix-");
          dirs.push(vmHome);
          chmodSync(vmHome, 0o700);
          const vmStore = runnerAgentCredentials(vmHome, true);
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
            signInMethod: "north",
          }),
        ),
      ).toBe("written");
    }
    expect(pending).toHaveLength(2 * launchPaths.length);
    expect(await host.attachCredentials("runner", pending)).toEqual([]);
  }, 60_000);
});
