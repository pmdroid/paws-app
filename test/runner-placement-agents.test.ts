import { expect, test } from "bun:test";
import {
  bindAgentAccount,
  createAgentAccount,
  postgresDb,
  recordRunnerAgentsSteps,
} from "../src/db";
import { createRunnerPlacement } from "../src/runner-placement";
import { createFakeAgentProvider } from "../src/plugins";
import { providerProgramPin } from "../src/runner-work";
import { tempStore } from "./pglite";
import { seed, seedCredential } from "./pglite-fixtures";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

test("only a runner with the workspace agent's exact program can take the saved profile", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const runnerId = await pair("test", 1, null);
    const itemId = "item";
    await queue(itemId);
    const agent = "sample-agent";
    const provider = createFakeAgentProvider(agent, "plugin");
    expect(providerProgramPin(provider)).toEqual({ program: null });
    provider.definition = {
      ...provider.definition,
      configSchema: { type: "object", properties: {} },
      configuration: { schemaVersion: 1, repoOverrideKeys: [] },
    };
    const pin = {
      name: "sample-program",
      version: "2.0.0",
      integrity: "sha512-" + "a".repeat(86) + "==",
    };
    provider.program = {
      agent,
      id: "sample",
      version: pin.version,
      integrity: pin.integrity,
      nativeVersion: null,
      packages: [pin],
      program: {
        package: pin.name,
        command: "agent",
        args: [],
        limitPhrases: [],
        restoresSessions: true,
      },
    };
    const { program } = providerProgramPin(provider);
    expect(providerProgramPin({ ...provider, program: { ...provider.program, id: "" } })).toEqual({
      program: null,
    });
    const row = { id: agent, label: provider.label, version: "1.0.0", program };
    let enabled = true;
    const workspaceId = workspace.id;
    const store = postgresDb(
      db.orm,
      () => new Map([[agent, provider.label]]),
      undefined,
      undefined,
      (id) => (id === workspaceId && enabled ? [row] : []),
    );
    async function signIn(host: string, label: string) {
      const account = await createAgentAccount(store, {
        workspaceId,
        ownerUserId: userId,
        agent,
        label,
        now: NOW,
      });
      await seedCredential(store, account.id, agent, NOW);
      await bindAgentAccount(store, {
        workspaceId,
        userId,
        accountId: account.id,
        runnerId: host,
        now: NOW,
      });
      return account;
    }
    const account = await signIn(runnerId, agent);
    const placement = createRunnerPlacement({ store, now: () => NOW });
    const input = { itemId, profile: { agent }, purpose: "work", role: "implementer" } as const;
    const reasons: string[] = [];
    const select = () =>
      placement.candidates({ ...input, onRejected: (r) => reasons.push(r.detail) });
    const prepare = () =>
      placement.candidates({
        ...input,
        purpose: "prepare",
        onRejected: (r) => reasons.push(r.detail),
      });
    const report = (target: string, version = pin.version) =>
      store.transaction((q) =>
        recordRunnerAgentsSteps(q, runnerId, [{ agent, status: "current", version, target }], NOW),
      );
    await report("different");
    expect(await select()).toEqual([]);
    expect(reasons.at(-1)).toContain("install");
    expect(await prepare()).toEqual([]);
    expect(reasons.at(-1)).toContain("install");
    await report(program!.id, "1.0.0");
    expect(await select()).toEqual([]);
    await report(program!.id);
    const incompatible = await pair("older", 1, null);
    await signIn(incompatible, "older");
    await store.transaction((q) =>
      recordRunnerAgentsSteps(
        q,
        incompatible,
        [{ agent, status: "current", version: pin.version, target: "other" }],
        NOW,
      ),
    );
    expect((await prepare()).map((r) => r.id)).toEqual([runnerId]);
    const [candidate] = await select();
    expect(candidate?.account?.accountId).toBe(account.id);
    const start = () =>
      store.transaction((q) =>
        placement.startedSteps(q, {
          ...input,
          runnerId,
          account: candidate!.account,
          commandId: "test",
          startedAt: NOW,
        }),
      );
    row.version = "1.1.0";
    await expect(start()).rejects.toThrow("policy");
    row.version = "1.0.0";
    await report("different");
    await expect(start()).rejects.toThrow(agent);
    await report(program!.id);
    enabled = false;
    await expect(start()).rejects.toThrow(agent);
    expect(await select()).toEqual([]);
    expect(reasons.at(-1)).toBe("Agent not installed: " + agent);
    enabled = true;
    await seed(store, (q) => q.orm.update(q.t.runnerHostStatus).set({ runnerVersion: "0.0.1" }));
    expect(await select()).toEqual([]);
    expect(reasons.at(-1)).toContain("Upgrade");
    expect(await prepare()).toEqual([]);
    expect(reasons.at(-1)).toContain("Upgrade");
  } finally {
    await close();
  }
});
