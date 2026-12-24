import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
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
} from "../src/db";
import { createRunnerWork } from "../src/runner-work";
import {
  RunnerCommandSchema,
  verifyRunnerCommand,
  type RunnerCommand,
} from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { writeExperimentalSettings } from "../src/config";
import {
  createAgentProviderRegistry,
  createFakeAgentProvider,
  createPluginRegistry,
  resolvePluginInputs,
} from "../src/plugins";
import { AGENT_PACKAGES } from "../src/agent-catalog";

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
      home: root,
      forWorkspace: (ws) => (allowed && ws === "ws" ? installed : undefined),
    },
  });
  try {
    await writeExperimentalSettings(root, { pluginSystem: true });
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
    const repository = {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
      baseSha: "a".repeat(40),
    };
    await bindWorkItemRepository(db, item.id, repository);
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
    const save = () =>
      db.transaction((q) =>
        saveRunProfileSteps(
          q,
          run.id,
          { pluginInputs, profiles: { implementer: command.profile } },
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
    await writeExperimentalSettings(root, { pluginSystem: false });
    await expect(work.assign(command)).rejects.toThrow(/disabled/);
    await expect(
      work.assign({ ...command, profile: { agent: "codex", model: null } }),
    ).rejects.toThrow(/Cannot convert/);
    await writeExperimentalSettings(root, { pluginSystem: true });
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
    await writeExperimentalSettings(root, { pluginSystem: false });
    expect(await poll()).toEqual([]);
    await writeExperimentalSettings(root, { pluginSystem: true });
    provider.definition = { ...provider.definition, implementationVersion: "1.0.0" };
    expect(await poll()).toEqual([]);
    provider.definition = { ...provider.definition, implementationVersion: "0.2.0" };
    expect(await poll()).toEqual([envelope]);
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
