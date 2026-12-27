import { execFileSync } from "node:child_process";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { git } from "../src/acp";
import { createAccountManagement } from "../src/account-management";
import { createAgentAuth } from "../src/agent-auth";
import { AGENT_PACKAGES } from "../src/agent-catalog";
import {
  beginImplementRun,
  bindAgentAccount,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  insertRunnerExecutionUsageSteps,
  postgresDb,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerAccountCapability,
  runnerAccountUnsupportedSteps,
  recordRunnerHostStatusSteps,
  saveRunProfileSteps,
  writeAgentAuthSteps,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  createAgentProviderRegistry,
  createFakeAgentProvider,
  createPluginRegistry,
  resolvePluginInputs,
  type AgentCredential,
  type AgentDeviceSignIn,
  type AgentTokenSignIn,
} from "../src/plugins";
import { publishRunnerAnswer } from "../src/runner-answers";
import {
  publishRunnerJob,
  runnerAgentCredentials,
  runnerSignInsLeft,
} from "../src/runner-execution";
import { bindingReadinessSteps, createRunnerPlacement } from "../src/runner-placement";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  agentCredentialContext,
  openForRunner,
  providerAccessFiles,
  verifyRunnerCommand,
  signRunnerCommand,
  withoutJournalTime,
  type RunnerCommand,
  type RunnerInstalledAgent,
} from "../src/runner-protocol";
import { createRunnerWork, providerProgramPin } from "../src/runner-work";
import { quotaSignal } from "../src/core";
import { pluginStopMessage, runRunnerWorker } from "../src/runner-worker";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { repositoryBinding } from "./repository-binding";
import { workspaceSettings } from "./plugin-values";

const linux = process.platform === "linux" && process.getuid!() !== 0;
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const AGENT = "sample-agent";
const EXECUTION = "01J00000000000000000000003";
const LIMITED = "01J00000000000000000000004";
const SAVED = {
  "api key": "sample-key-private",
  "device sign-in": "access-private",
  "pasted token": "pasted-private",
};
const SECRETS = /sample-key-private|pasted-private|access-private|refresh-private|device-private/;

test("a plugin stop recognises its own limit and retains the reset time", () => {
  const message = "Monthly allowance gone, resets in 2 hours";
  expect(quotaSignal(pluginStopMessage(message, ["MONTHLY ALLOWANCE GONE"]), 1000)).toMatchObject({
    state: "exhausted",
    resetsAt: 7201000,
  });
  expect(pluginStopMessage(message, ["different"])).toBe(message);
});

for (const [kind, program] of [
  ["api key", false],
  ["device sign-in", false],
  ["pasted token", false],
  ["api key", true],
  ["device sign-in", true],
  ["pasted token", true],
] as const)
  test.skipIf(!linux)(
    `a run on a plugin agent${program ? "'s installed program" : ""} uses the ${kind} its member saved, and nothing shows it`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paws-member-run-"));
      const store = await tempStore();
      const logged: string[] = [];
      const restore = setJournalSink((line) => logged.push(line));
      let time = Date.now();
      const now = () => time;
      const capability = {
        providerId: AGENT,
        implementationVersion: "0.2.0",
        runnerIntegrationId: program ? ("plugin" as const) : ("codex" as const),
      };
      const auth = kind === "api key" ? ("api-key" as const) : ("access-only" as const);
      const policy = { provider: capability, auth, publicFields: {} };
      const credential = (): AgentCredential => ({
        files: [
          {
            path: "private.json",
            data: Buffer.from('{"access":"access-private","refresh":"refresh-private"}').toString(
              "base64",
            ),
          },
        ],
        expiresAt: time + 1_800_000,
      });
      const device: AgentDeviceSignIn = {
        kind: "device",
        id: "plan",
        billing: "subscription",
        start: async () => ({
          deviceId: "device-private",
          userCode: "ABCD",
          verificationUri: "https://sample.test/device",
          intervalSeconds: 5,
          expiresAt: time + 600_000,
        }),
        poll: async () => ({ state: "signed-in", credential: credential() }),
        refresh: async () => credential(),
        runnerFiles: ({ files, expiresAt }) => {
          const saved = JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
          return providerAccessFiles(
            policy,
            { accessToken: saved.access, expiresAt, fields: {} },
            time,
          );
        },
      };
      const pasted: AgentTokenSignIn = {
        kind: "token",
        id: "plan",
        billing: "subscription",
        help: "Paste the sample token.",
        check: async (token) =>
          token === "pasted-private"
            ? {
                files: [{ path: "token.json", data: Buffer.from(token).toString("base64") }],
                expiresAt: 0,
              }
            : null,
        runnerFiles: ({ files, expiresAt }) =>
          providerAccessFiles(
            policy,
            {
              accessToken: Buffer.from(files[0]!.data, "base64").toString(),
              expiresAt,
              fields: {},
            },
            time,
          ),
      };
      const base = createFakeAgentProvider();
      const trace = join(root, "trace.json");
      const script = join(root, "script.json");
      const target = program
        ? JSON.parse(
            execFileSync(
              "python3",
              [
                "-I",
                "-B",
                join(import.meta.dir, "local/plugin-turn.py"),
                root,
                fakeAgent,
                process.execPath,
              ],
              { encoding: "utf8" },
            ),
          )
        : undefined;
      const provider = {
        ...base,
        ...(program
          ? {
              runnerIntegrationId: "plugin",
              restoresSessions: false,
              program: {
                ...target,
                program: {
                  ...target.program,
                  args: [trace, script],
                  limitPhrases: ["monthly allowance gone"],
                  restoresSessions: false,
                },
              },
            }
          : {}),
        definition: {
          ...base.definition,
          settings: workspaceSettings({ label: { type: "string" } }),
        },
        signIns: [
          kind === "pasted token" ? pasted : device,
          {
            kind: "api-key" as const,
            id: "key",
            billing: "api_key" as const,
            vendor: "Sample",
            check: async (key: string) => key === "sample-key-private",
          },
        ],
      };
      const installed = createAgentProviderRegistry({
        integrations: AGENT_PACKAGES,
        builtins: [],
        pluginSystem: true,
        experimental: () => [provider],
        allowed: new Set([AGENT]),
      });
      const db = postgresDb(store.db.orm, installed.labels, undefined, undefined, () => [
        {
          id: AGENT,
          label: provider.label,
          version: capability.implementationVersion,
          ...providerProgramPin(provider),
        },
      ]);
      const secretsDir = join(root, "secrets");
      const agentAuth = createAgentAuth({
        store: db,
        secretsDir,
        now,
        providers: [],
        plugins: (id) => (id === AGENT ? provider : undefined),
      });
      const keys = generateKeyPairSync("ed25519");
      const work = createRunnerWork({
        store: db,
        secretsDir,
        keyId: "fixture",
        privateKey: keys.privateKey,
        eventKey: Buffer.alloc(32, 7),
        now,
        providerPilot: {
          credentials: { refresh: (id) => agentAuth.refresh(id) },
          forWorkspace: () => installed,
        },
      });
      try {
        const userId = await putWorkspaceUser(db, {
          id: "ada",
          linearUserId: "ada",
          name: "Ada",
          email: "ada@example.invalid",
        });
        await consumeWorkspaceBootstrap(db, {
          id: "ws",
          organizationId: "org",
          name: "Test",
          userId,
          tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", time)),
          now: time,
        });
        const answers: string[] = [];
        const api = createAccountManagement({
          store: db,
          secretsDir,
          now,
          agentAuth,
          plugins: () => provider,
        });
        const send = async (method: string, path = "", body?: unknown) => {
          const response = (await api(
            new Request("http://localhost/api/runners/agent-accounts" + path, {
              method,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
            { workspaceId: "ws", userId, role: "member", authenticatedAt: time, teamIds: [] },
          ))!;
          const text = await response.text();
          answers.push(text);
          expect(response.status).toBeLessThan(300);
          return JSON.parse(text);
        };
        const { id: accountId } = await send("POST", "", { agent: AGENT, label: "Mine" });
        if (kind === "api key")
          await send("PUT", `/${accountId}/api-key`, { key: "sample-key-private" });
        else if (kind === "pasted token")
          await send("PUT", `/${accountId}/token`, { token: "pasted-private" });
        else {
          await send("POST", `/${accountId}/device`);
          time += 5000;
          expect(await send("GET", `/${accountId}/device`)).toEqual({ state: "signed-in" });
        }
        await send("GET");

        const source = join(root, "source");
        const env = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        };
        await git(["init", "-b", "main", source]);
        writeFileSync(join(source, "original.txt"), "original");
        await git(["-C", source, "add", "."]);
        await git(["-C", source, "commit", "-m", "initial"], { env });
        const baseSha = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
        const repositoryBundle = join(root, "source.bundle");
        await git(["-C", source, "bundle", "create", repositoryBundle, "--all"]);
        chmodSync(repositoryBundle, 0o600);

        await seed(
          db,
          (q) =>
            q.orm.insert(q.t.runner).values({
              id: "box",
              workspaceId: "ws",
              ownerUserId: userId,
              name: "box",
              status: "active",
              createdAt: time,
              lastSeenAt: time,
            }),
          (q) =>
            q.orm
              .insert(q.t.workspaceRepository)
              .values({ workspaceId: "ws", repository: "fixture/repository", teamId: "team" }),
        );
        const binding = await bindAgentAccount(db, {
          userId,
          workspaceId: "ws",
          runnerId: "box",
          accountId,
          now: time,
        });
        const authority = await initializeRunnerAuthority(join(root, "issuer"));
        const key = await createRunnerKey(root);
        const issued = await authority.issue(key.csr);
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerCertificate).values({
            fingerprint: issued.fingerprint,
            serial: issued.serial,
            runnerId: "box",
            pem: issued.pem,
            notBefore: 0,
            notAfter: time * 2,
            acceptedUntil: time * 2,
          }),
        );
        await db.transaction((q) =>
          recordRunnerHostStatusSteps(q, "box", { runnerVersion: "1.0.0" }, time),
        );
        const held = { bindingId: binding.id, agent: AGENT, provider: capability };
        await recordRunnerAccountCapability(db, "box", { protocol: 3, bindings: [held] }, time);
        const item = await insertQueuedItem(db, { id: "item", now: time, sessionKey: "session" });
        const { run } = await beginImplementRun(db, item.id, time);
        await recordLinearInstallation(db, {
          organizationId: "org",
          oauthClientId: "client",
          appUserId: "app",
          sessionId: "session",
          teamId: "team",
          observedAtMs: time,
        });
        await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "ada" });
        const repository = { id: "fixture/repository", baseSha };
        await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ ownerUserId: userId })
            .where(eq(q.t.workItem.id, item.id)),
        );
        const command: Extract<RunnerCommand, { type: "run" }> = {
          id: "work-1",
          type: "run",
          runnerId: "box",
          workspaceId: "ws",
          runId: run.id,
          itemId: item.id,
          generation: 1,
          issuedAt: time,
          expiresAt: time + 600_000,
          repository,
          profile: { agent: AGENT, model: null },
          prompt: "Implement the issue",
          checkpoint: false,
          account: { accountId, bindingId: binding.id },
        };
        await db.transaction((q) =>
          saveRunProfileSteps(
            q,
            run.id,
            {
              pluginInputs: resolvePluginInputs(createPluginRegistry([provider]), {
                [`agent-provider:${AGENT}`]: { label: "sample" },
              }),
              profiles: { implementer: command.profile },
            },
            time,
          ),
        );
        const installedPrograms: RunnerInstalledAgent[] = [];
        const beat = (agents: RunnerInstalledAgent[], bindings: (typeof held)[] = []) =>
          work.heartbeat(
            "box",
            1,
            {},
            undefined,
            undefined,
            undefined,
            agents,
            undefined,
            undefined,
            undefined,
            undefined,
            { protocol: 3, bindings },
            undefined,
            true,
          );
        if (program) {
          const reply = await beat([]);
          const current = reply.agents?.find((t) => t.agent === AGENT);
          expect(current).toEqual({
            ...provider.program,
            id: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
          const first = current!.id;
          provider.program!.program.args.push("changed");
          const changed = await beat([]);
          expect(changed.agents?.find((t) => t.agent === AGENT)?.id).not.toBe(first);
          provider.program!.program.args.pop();
          await expect(work.assign(command)).rejects.toThrow("install the plugin program");
          installedPrograms.push({
            agent: AGENT,
            version: current!.version,
            status: "current",
            target: first,
          });
          await beat(installedPrograms);
          expect(
            await db.run((q) => runnerAccountUnsupportedSteps(q, "box", binding.id, AGENT)),
          ).toBeNull();
          command.resumeSessionId = "unsupported";
        }
        await work.assign(command);
        if (program) expect(await work.commands("box", { providerLaunch: true })).toEqual([]);

        const [delivery] = await work.commands("box", {
          providerLaunch: true,
          pluginPrograms: program,
        });
        const verifier = {
          runnerId: "box",
          workspaceId: "ws",
          now: time,
          trustedKeys: new Map([["fixture", keys.publicKey]]),
          claimCommand: () => true,
          providerBindings: program ? [] : [held],
          installedPrograms,
        };
        const checked = verifyRunnerCommand(delivery!, verifier);
        if (program && checked.ok && checked.command.type === "run")
          expect(checked.command.resumeSessionId).toBeUndefined();
        if (!checked.ok || checked.command.type !== "run") throw new Error("Command was refused");
        if (program) {
          const agent = "claude";
          const version = capability.implementationVersion;
          const implementation = {
            kind: "package" as const,
            package: "@pmdroid/paws-plugin-claude",
            version,
            sha256: "a".repeat(64),
          };
          const ref = checked.command.provider!;
          const adapter = { ...ref.program!, agent, implementation };
          const launch = { ...ref, providerId: agent, implementation, program: adapter };
          const profile = { ...checked.command.profile, agent };
          const packaged = { ...checked.command, profile, provider: launch };
          const claims = new Set<string>();
          const claimCommand = (id: string) => !claims.has(id) && !!claims.add(id);
          function verify(payload: RunnerCommand, pin?: typeof implementation) {
            const { privateKey } = keys;
            const fresh = signRunnerCommand({ keyId: "fixture", privateKey, command: payload });
            const envelope = { ...fresh, credential: delivery!.credential };
            const row = { ...installedPrograms[0]!, agent, implementation: pin };
            const context = { ...verifier, claimCommand, installedPrograms: [row] };
            return verifyRunnerCommand(envelope, context);
          }
          expect(verify(packaged).ok).toBe(false);
          expect(verify(packaged, { ...implementation, sha256: "b".repeat(64) }).ok).toBe(false);
          expect(verify(packaged, { ...implementation, version: "1.2.3" }).ok).toBe(false);
          expect(verify(packaged, implementation).ok).toBe(true);
          expect(verify({ ...packaged, provider: undefined })).toMatchObject({
            reason: "replayed",
          });
        }
        const files = JSON.parse(
          openForRunner(
            readFileSync(key.keyPath, "utf8"),
            delivery!.credential!.sealed!,
            agentCredentialContext(command.id, accountId, delivery!.credential!.version),
          ),
        );

        const { version } = delivery!.credential!;
        const again = await work.refreshCredential("box", {
          accountId,
          commandId: command.id,
          afterVersion: version,
        });
        // Why: A pasted token never gets a new version, so the runner gets the same one again before its access ends.
        expect(again).toMatchObject(
          kind === "pasted token" ? { state: "ready", version } : { state: "wait" },
        );

        if (kind === "device sign-in") {
          await db.transaction((q) =>
            writeAgentAuthSteps(
              q,
              accountId,
              JSON.stringify({ state: "signed-in", version, expiresAt: time + 1, failures: 0 }),
            ),
          );
          const poll = () =>
            work.commands("box", { providerLaunch: true, pluginPrograms: program });
          const [waiting] = await poll();
          // Why: An installed program needs its access up front, so its command waits for the renewal.
          if (program) expect(waiting).toBeUndefined();
          else {
            expect(waiting?.payload).toBe(delivery!.payload);
            expect(waiting?.credential).toBeUndefined();
            expect(verifyRunnerCommand(waiting!, verifier).ok).toBe(true);
          }
          const renewed = await work.refreshCredential("box", { accountId, commandId: command.id });
          expect(renewed).toMatchObject({ state: "ready", version: version + 1 });
          if (!program) expect(await poll()).toEqual([]);
        }
        if (program) {
          provider.definition = { ...provider.definition, implementationVersion: "0.3.0" };
          const next = provider.program!;
          for (const pin of next.packages) if (pin.version === next.version) pin.version = "1.1.0";
          next.version = "1.1.0";
          const wanted = (await beat(installedPrograms, [held])).agents?.find(
            (t) => t.agent === AGENT,
          );
          const updated = { ...installedPrograms[0]!, version: "1.1.0", target: wanted!.id };
          expect(updated.target).not.toBe(installedPrograms[0]!.target);
          await beat([updated], [held]);
          // Why: The running turn finishes on the version it started with and can still renew its sign-in.
          expect(
            await work.refreshCredential("box", { accountId, commandId: command.id }),
          ).toMatchObject({ state: "ready" });
          expect(
            await work.commands("box", { providerLaunch: true, pluginPrograms: true }),
          ).toEqual([]);
          // Why: A plugin from a file can change its program and settings without a new version.
          const settings = provider.definition.settings!;
          for (const change of [
            {},
            {
              settings: {
                ...settings,
                schema: {
                  ...settings.schema,
                  properties: { label: { type: "string" }, area: { type: "string" } },
                  required: ["area"],
                },
              },
            },
          ]) {
            provider.definition = {
              ...provider.definition,
              ...change,
              implementationVersion: "0.2.0",
            };
            expect(
              await work.refreshCredential("box", { accountId, commandId: command.id }),
            ).toMatchObject({ state: "ready" });
          }
        }

        const home = join(root, "home");
        mkdirSync(home, { mode: 0o700 });
        const uid = process.getuid!();
        const gid = process.getgid!();
        const spool = { root: join(root, "spool"), runnerUid: uid, agentGid: gid };
        const results = { root: join(root, "results"), agentUid: uid, resultsGid: gid };
        for (const [path, mode] of [
          [spool.root, 0o750],
          [results.root, 0o770],
        ] as const) {
          mkdirSync(path);
          chmodSync(path, mode);
        }
        const credentials = runnerAgentCredentials(home);
        const account = checked.command.account!;
        credentials.writeProvider(account, policy, files, time);
        const path = join(home, ".paws-accounts", binding.id, ".paws/agent-credential.json");
        const received = readFileSync(path, "utf8");
        expect(received).toContain(SAVED[kind]);
        expect(received).not.toContain("refresh-private");
        const digest = createHash("sha256").update(received).digest("hex");
        const marker = join(root, "ready");
        const turn = checked.command;
        let touched = false;
        const logs: string[] = [];
        async function runTurn(executionId: string, steps: unknown[]) {
          writeFileSync(script, JSON.stringify({ sessionId: "session-1", steps }));
          publishRunnerJob(spool, { executionId, command: turn }, { repositoryBundle });
          let finished = false;
          const answered = new Set<string>();
          const events = join(results.root, executionId, "events.jsonl");
          const running = runRunnerWorker({
            executionId,
            spool,
            results,
            home,
            workRoot: join(root, "work", executionId),
            ...(program
              ? {
                  pluginInstallation: {
                    base: join(root, "opt"),
                    status: join(root, "status/status.json"),
                  },
                }
              : {
                  providerIntegration: {
                    provider: capability,
                    auth,
                    command: process.execPath,
                    args: [fakeAgent, trace, script],
                  },
                }),
          }).finally(() => (finished = true));
          await waitFor(
            () => {
              if (existsSync(events))
                for (const line of readFileSync(events, "utf8").split("\n").slice(0, -1)) {
                  const event = withoutJournalTime(JSON.parse(line));
                  if (event.type === "closeout_policy" && !answered.has(event.requestId)) {
                    publishRunnerAnswer(spool, executionId, {
                      requestId: event.requestId,
                      answer: "{}",
                    });
                    answered.add(event.requestId);
                  }
                }
              if (!touched && existsSync(marker)) {
                credentials.writeProvider(account, policy, files, time);
                touched = true;
              }
              return finished;
            },
            { timeoutMs: 15_000 },
          );
          const result = await running;
          logs.push(
            JSON.stringify(result),
            readFileSync(trace, "utf8"),
            readFileSync(events, "utf8"),
          );
          return result;
        }
        const result = await runTurn(EXECUTION, [
          { type: "provider_rotation", marker, before: digest, after: digest },
          { type: "end" },
        ]);
        expect(touched).toBe(true);
        expect(result.run).toMatchObject({ stopReason: "end_turn" });
        expect(
          JSON.parse(readFileSync(trace, "utf8")).methods.filter(
            (method: string) => method === "session/prompt",
          ),
        ).toHaveLength(1);
        if (program) {
          const { run: failed } = await runTurn(LIMITED, [
            { type: "turn_error", message: "Monthly allowance gone, resets in 2 hours" },
          ]);
          const placement = createRunnerPlacement({ store: db, now });
          await db.transaction(function* (q) {
            yield* insertRunnerExecutionUsageSteps(q, {
              commandId: turn.id,
              runnerId: "box",
              ownerUserId: userId,
              itemId: item.id,
              runId: run.id,
              agent: AGENT,
              model: null,
              role: "implementer",
              purpose: "work",
              startedAt: time,
              placementReason: null,
            });
            const finish = yield* placement.finishedSteps(q, {
              commandId: turn.id,
              runnerId: "box",
              profile: turn.profile,
              result: {
                ...failed,
                handedOver: undefined,
                executionId: LIMITED,
                commandId: turn.id,
              },
              finishedAt: time,
            });
            expect(finish).toMatchObject({ retryable: true });
          });
          // Why: The phrase comes from the plugin. It pauses the account until the reset the agent named.
          const ready = await db.run((q) =>
            bindingReadinessSteps(q, {
              bindingId: binding.id,
              now: time + 1,
              runnerCapacity: false,
            }),
          );
          expect(ready).toMatchObject({ ready: false, reason: "exhausted" });
          expect(ready.ready || ready.until).toBeGreaterThanOrEqual(time + 7_200_000);
        }
        // Why: Doctor and the session page show only what these tables hold.
        const tables = await db.run(function* (q) {
          const rows: Record<string, unknown[]> = {};
          for (const [name, table] of Object.entries(q.t))
            if (is(table, PgTable)) rows[name] = yield* q.all(q.orm.select().from(table));
          return rows;
        });
        expect(tables["agentAccountCredential"]).toHaveLength(1);
        expect(tables["runnerCommand"]).toHaveLength(1);
        expect(
          [
            answers.join(),
            logged.join(),
            JSON.stringify(delivery),
            JSON.stringify(tables),
            ...logs,
          ].join("\n"),
        ).not.toMatch(SECRETS);
        credentials.removeProvider(account, capability);
        expect(runnerSignInsLeft(home)).toEqual([]);
      } finally {
        restore();
        await store.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
