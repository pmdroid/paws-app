import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  createAgentAccount,
  bindAgentAccount,
  postgresDb,
  recordRunnerAccountCapability,
  recordRunnerHostStatusSteps,
  saveRunProfileSteps,
  commandAccount,
  setAgentAccountEnabled,
  setAgentAccountAuthSteps,
  writeAgentAuthSteps,
} from "../src/db";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { writeAgentCredentialSteps } from "../src/credentials";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  RunnerCommandSchema,
  agentCredentialContext,
  openForRunner,
  providerAccess,
  providerAccessFiles,
  signRunnerCommand,
  verifyRunnerCommand,
  type RunnerCommand,
} from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import {
  createAgentProviderRegistry,
  createFakeAgentProvider,
  createPluginRegistry,
  resolvePluginInputs,
} from "../src/plugins";
import { AGENT_PACKAGES } from "../src/agent-catalog";
import { repositoryBinding } from "./repository-binding";

test("provider commands require a dedicated current binding, frozen profile and live gate at both assignment and delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-pilot-"));
  const store = await tempStore();
  const agent = "sample-agent";
  const provider = createFakeAgentProvider();
  provider.definition = {
    ...provider.definition,
    configSchema: { type: "object", properties: { label: { type: "string" } } },
    configuration: { schemaVersion: 1, repoOverrideKeys: [] },
  };
  const installed = createAgentProviderRegistry({
    integrations: AGENT_PACKAGES,
    builtins: [],
    pluginSystem: true,
    experimental: () => [provider],
    allowed: new Set([agent]),
  });
  const db = postgresDb(store.db.orm, installed.labels);
  const now = Date.now();
  const keys = generateKeyPairSync("ed25519");
  let allowed = true;
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: keys.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
    providerPilot: {
      forWorkspace: (ws) => (allowed && ws === "ws" ? installed : undefined),
    },
  });
  try {
    const userId = await putWorkspaceUser(db, {
      id: "me",
      linearUserId: "owner",
      name: "Owner",
      email: "owner@example.invalid",
    });
    const workspace = await consumeWorkspaceBootstrap(db, {
      id: "ws",
      organizationId: "org",
      name: "Test",
      userId,
      tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
      now,
    });
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          id: "box",
          workspaceId: workspace.id,
          ownerUserId: userId,
          name: "box",
          status: "active",
          createdAt: now,
          lastSeenAt: now,
        }),
      (q) =>
        q.orm
          .insert(q.t.workspaceRepository)
          .values({ workspaceId: workspace.id, repository: "fixture/repository", teamId: "team" }),
    );
    const item = await insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      sessionId: "session",
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
    const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
    await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    const command: Extract<RunnerCommand, { type: "run" }> = {
      id: "work-1",
      type: "run",
      runnerId: "box",
      workspaceId: workspace.id,
      runId: run.id,
      itemId: item.id,
      generation: 1,
      issuedAt: now,
      expiresAt: now + 600_000,
      repository,
      profile: { agent, model: null },
      prompt: "Implement the issue",
    };

    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, item.id)),
    );
    const account = await createAgentAccount(db, {
      ownerUserId: userId,
      workspaceId: "ws",
      agent,
      label: "Pilot",
      now,
    });
    const binding = await bindAgentAccount(db, {
      userId,
      workspaceId: "ws",
      runnerId: "box",
      accountId: account.id,
      now,
    });
    command.account = { accountId: account.id, bindingId: binding.id };
    const pluginInputs = resolvePluginInputs(createPluginRegistry([provider]), {
      "agent-provider:sample-agent": { label: "never sent to runner" },
    });
    const save = (implementationVersion = pluginInputs[0]!.implementationVersion) =>
      db.transaction((q) =>
        saveRunProfileSteps(
          q,
          run.id,
          {
            pluginInputs: [{ ...pluginInputs[0], implementationVersion }],
            profiles: { implementer: command.profile },
          },
          now,
        ),
      );
    await save();
    const version = (runnerVersion: string) =>
      db.transaction((q) => recordRunnerHostStatusSteps(q, "box", { runnerVersion }, now));
    await version("0.1.10");
    await expect(work.assign(command)).rejects.toThrow(/Upgrade/);
    await version("1.0.0");
    const cap = {
      providerId: agent,
      implementationVersion: "0.2.0",
      runnerIntegrationId: "codex" as const,
    };
    const held = { bindingId: binding.id, agent, provider: cap };
    await recordRunnerAccountCapability(
      db,
      "box",
      { protocol: 3, bindings: [{ agent, bindingId: binding.id }] },
      now,
    );
    await expect(work.assign(command)).rejects.toThrow(/compatible/);
    await recordRunnerAccountCapability(db, "box", { protocol: 3, bindings: [held] }, now);
    await expect(
      work.assign({ ...command, profile: { agent: "codex", model: null } }),
    ).rejects.toThrow(/Cannot convert/);
    const ref = { ...cap, settingsSnapshotId: pluginInputs[0]!.digest };
    await expect(
      work.assign({
        ...command,
        resumeSessionId: "s",
        provider: { ...ref, settingsSnapshotId: "a".repeat(64) },
      }),
    ).rejects.toThrow(/changed/);
    expect(await commandAccount(db, command.id)).toBeNull();
    const payer = (paidBy: "workspace" | "member") =>
      seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ paidBy }).where(eq(q.t.workItem.id, item.id)),
      );
    await payer("workspace");
    await expect(work.assign(command)).rejects.toThrow("Provider account is unavailable");
    expect(await commandAccount(db, command.id)).toBeNull();
    await payer("member");
    const { envelope } = await work.assign(command);
    const json = Buffer.from(envelope.payload, "base64url").toString();
    expect(json).not.toContain("never sent");
    expect(JSON.parse(json).provider).toEqual(ref);
    expect(
      RunnerCommandSchema.safeParse({ ...command, provider: { ...ref, command: "sh" } }).success,
    ).toBe(false);
    expect(await commandAccount(db, command.id)).toMatchObject({ agent, accountId: account.id });
    expect(
      RunnerCommandSchema.safeParse({
        ...command,
        profile: { agent: "codex", model: null },
        provider: { ...ref, providerId: "codex" },
      }).success,
    ).toBe(false);
    const verifier = {
      runnerId: "box",
      workspaceId: "ws",
      now,
      trustedKeys: new Map([["fixture", keys.publicKey]]),
      claimCommand: () => true,
    };
    expect(verifyRunnerCommand(envelope, verifier)).toEqual({ ok: false, reason: "unknown_agent" });
    expect(verifyRunnerCommand(envelope, { ...verifier, providerBindings: [held] }).ok).toBe(true);
    const stale = { ...held, provider: { ...cap, implementationVersion: "0.3.0" } };
    expect(verifyRunnerCommand(envelope, { ...verifier, providerBindings: [stale] }).ok).toBe(
      false,
    );
    const poll = () => work.commands("box", { providerLaunch: true });
    expect(await work.commands("box")).toEqual([]);
    expect(await poll()).toEqual([envelope]);
    await payer("workspace");
    expect(await poll()).toEqual([]);
    await payer("member");
    await db.transaction((q) =>
      saveRunProfileSteps(
        q,
        run.id,
        {
          profiles: { implementer: command.profile },
          pluginInputs: [{ ...pluginInputs[0], values: { label: "drift" } }],
        },
        now,
      ),
    );
    expect(await poll()).toEqual([]);
    await save();
    expect(await poll()).toEqual([envelope]);
    await recordRunnerAccountCapability(db, "box", { protocol: 3, bindings: [stale] }, now);
    expect(await poll()).toEqual([]);
    await recordRunnerAccountCapability(db, "box", { protocol: 3, bindings: [held] }, now);
    allowed = false;
    expect(await poll()).toEqual([]);
    allowed = true;
    provider.definition = { ...provider.definition, implementationVersion: "1.0.0" };
    expect(await poll()).toEqual([]);
    provider.definition = { ...provider.definition, implementationVersion: "0.2.0" };
    expect(await poll()).toEqual([envelope]);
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
        notAfter: now * 2,
        acceptedUntil: now * 2,
      }),
    );
    const secretsDir = join(root, "secrets");
    const request = { accountId: account.id, commandId: command.id };
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64");
    const apiKey = { kind: "api_key" as const, agent, key: "member-secret" };
    const credential = (revision: number, expiresAt?: number) =>
      db.transaction(function* (q) {
        const result = yield* writeAgentCredentialSteps(q, secretsDir, {
          accountId: account.id,
          runnerId: null,
          version: revision,
          now,
          auth: "api_key",
          signInMethod: expiresAt ? "device" : "key",
          blob: JSON.stringify(
            expiresAt
              ? [{ path: "private.json", data: encode({ refreshToken: "never-send" }) }]
              : [{ path: ".paws/api-key.json", data: encode(apiKey) }],
          ),
        });
        expect(result).toBe("written");
        if (expiresAt) yield* setAgentAccountAuthSteps(q, account.id, "subscription");
        if (expiresAt)
          yield* writeAgentAuthSteps(
            q,
            account.id,
            JSON.stringify({ state: "signed-in", expiresAt, version: revision }),
          );
      });
    let refreshes = 0;
    let failRefresh = false;
    let refused = false;
    const restart = (
      supported = true,
      approved?: NonNullable<Parameters<typeof createRunnerWork>[0]["providerPilot"]>["approved"],
    ) =>
      createRunnerWork({
        store: db,
        secretsDir,
        keyId: "fixture",
        privateKey: keys.privateKey,
        eventKey: Buffer.alloc(32, 7),
        now: () => now,
        providerPilot: {
          approved,
          forWorkspace: () => (allowed ? installed : undefined),
          ...(supported
            ? {
                credentials: {
                  async refresh(id: string, signal: AbortSignal) {
                    expect(signal.aborted).toBe(false);
                    expect(id).toBe(account.id);
                    refreshes++;
                    if (refused) return false;
                    if (failRefresh) throw Error("never-send");
                    await credential(3, now + 600_000);
                    return true;
                  },
                },
              }
            : {}),
        },
      });
    const decrypt = (received: { version: number; sealed?: string }) =>
      JSON.parse(
        openForRunner(
          readFileSync(key.keyPath, "utf8"),
          received.sealed!,
          agentCredentialContext(command.id, account.id, received.version),
        ),
      );
    await credential(1);
    await expect(restart(false).refreshCredential("box", request)).rejects.toThrow(/newer runner/);
    const [delivery] = await restart().commands("box", { providerLaunch: true });
    expect(delivery?.credential?.version).toBe(1);
    const keyFiles = decrypt(delivery!.credential!);
    expect(
      providerAccess({ provider: cap, auth: "api-key", publicFields: {} }, keyFiles, now),
    ).toEqual(apiKey);
    expect(() =>
      providerAccess({ provider: cap, auth: "access-only", publicFields: {} }, keyFiles, now),
    ).toThrow();
    expect(JSON.stringify(delivery)).not.toContain(apiKey.key);
    await version("0.1.10");
    await expect(restart().refreshCredential("box", request)).rejects.toThrow(/newer runner/);
    await version("1.0.0");
    const policy = { provider: cap, auth: "access-only" as const, publicFields: {} };
    provider.signIns = [
      ...provider.signIns,
      {
        id: "device",
        kind: "device",
        billing: "subscription",
        async start() {
          throw Error();
        },
        async poll() {
          throw Error();
        },
        async refresh() {
          throw Error();
        },
        runnerFiles({ expiresAt }) {
          return providerAccessFiles(
            policy,
            { expiresAt, accessToken: "short-lived", fields: {} },
            now,
          );
        },
      },
    ];
    await credential(2, now - 1);
    const markLease = (lockUntil: number) =>
      db.transaction((q) =>
        writeAgentAuthSteps(
          q,
          account.id,
          JSON.stringify({ state: "signed-in", expiresAt: now - 1, version: 2, lockUntil }),
        ),
      );
    await markLease(now + 10000);
    expect(await restart().refreshCredential("box", request)).toEqual({ state: "wait" });
    expect(refreshes).toBe(0);
    await markLease(now - 1);
    const refreshed = await restart().refreshCredential("box", { ...request, afterVersion: 2 });
    if (refreshed.state !== "ready") throw Error("Expected central rotation");
    expect(refreshed.version).toBe(3);
    expect(providerAccess(policy, decrypt(refreshed), now)).toMatchObject({
      accessToken: "short-lived",
    });
    expect(refreshes).toBe(1);
    expect(await restart().refreshCredential("box", request)).toMatchObject({
      state: "ready",
      version: 3,
    });
    expect(await restart().refreshCredential("box", { ...request, afterVersion: 3 })).toEqual({
      state: "wait",
    });
    // Why: An update of the agent must not end the turn that a runner already works on.
    provider.definition = { ...provider.definition, implementationVersion: "1.0.0" };
    expect(await restart().refreshCredential("box", request)).toMatchObject({ version: 3 });
    expect(await poll()).toEqual([]);
    const other = {
      kind: "package" as const,
      package: "@pmdroid/paws-plugin-other",
      version: "1.0.0",
      sha256: "a".repeat(64),
    };
    await expect(
      restart(true, new Map([[provider, other]])).refreshCredential("box", request),
    ).rejects.toThrow();
    allowed = false;
    await expect(restart().refreshCredential("box", request)).rejects.toThrow();
    allowed = true;
    provider.definition = { ...provider.definition, implementationVersion: "0.2.0" };
    // Why: The same holds when Paws goes back to the turn's version after the run saved the new one.
    await save("1.0.0");
    expect(await restart().refreshCredential("box", request)).toMatchObject({ version: 3 });
    await save();
    await expect(
      restart().refreshCredential("box", { ...request, commandId: "other" }),
    ).rejects.toThrow();
    await expect(
      restart().refreshCredential("box", { ...request, afterVersion: 4 }),
    ).rejects.toThrow();
    await expect(
      restart().storeCredential("box", { accountId: account.id, version: 4, files: [] }),
    ).rejects.toThrow();
    await expect(restart().currentCredential("box", account.id)).rejects.toThrow();
    allowed = false;
    await expect(restart().refreshCredential("box", request)).rejects.toThrow();
    allowed = true;
    await credential(4, now - 1);
    failRefresh = true;
    const builtin = signRunnerCommand({
      keyId: "fixture",
      privateKey: keys.privateKey,
      command: {
        id: "other",
        runnerId: "box",
        workspaceId: "ws",
        issuedAt: now,
        expiresAt: now + 60_000,
        type: "login_check",
        agent: "claude",
      },
    });
    expect(await restart().attachCredentials("box", [delivery!, builtin])).toEqual([
      envelope,
      builtin,
    ]);
    expect(refreshes).toBe(1);
    expect(await restart(false).attachCredentials("box", [envelope, builtin])).toEqual([
      envelope,
      builtin,
    ]);
    const refreshHttp = async (commandId = command.id) => {
      const response = await createRunnerWorkHttp(restart())(
        new Request("https://runner.test/v1/agent-credentials/refresh", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...request, commandId }),
        }),
        "box",
      );
      return [response!.status, await response!.json()];
    };
    expect(await refreshHttp()).toEqual([503, { error: "Paws is busy. Retry the request." }]);
    refused = true;
    expect(await refreshHttp()).toEqual([
      409,
      { error: "Plugin agent sign-in unavailable. Sign in again." },
    ]);
    expect(await refreshHttp("other")).toEqual([
      409,
      { error: "Runner work is fenced.", code: "fenced" },
    ]);
    await setAgentAccountEnabled(db, {
      workspaceId: "ws",
      accountId: account.id,
      enabled: false,
      now,
    });
    expect(await poll()).toEqual([]);
    expect(await commandAccount(db, command.id)).toMatchObject({ agent });
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
