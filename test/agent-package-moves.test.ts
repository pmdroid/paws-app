import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  agentCopies,
  beginImplementRun,
  confirmRunnerWorkTeardownSteps,
  deletePluginPackageSteps,
  endRunnerWorkSteps,
  getRunProfileSteps,
  listRunnerAgents,
  pluginPackagesSteps,
  postgresDb,
  recordRunnerHostStatusSteps,
  requestRunnerAgentUpdateSteps,
  runnerAgentBindingsSteps,
  runnerAgentPinSteps,
  saveRunProfileSteps,
  touchRunnerSeenSteps,
} from "../src/db";
import {
  installedPluginChecks,
  keepBundledAgents,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { builtinAgentProviders } from "../src/plugins";
import {
  commandAgentPackage,
  runnersInstallAgentPackages,
  verifyRunnerCommand,
  type RunnerInstalledAgent,
} from "../src/runner-protocol";
import { eligibleRunnersSteps } from "../src/runner-placement";
import { agentPackageTargets, createRunnerWork } from "../src/runner-work";
import { installPackagedPlugin } from "./packaged-plugin";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW, REPOSITORY } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const AGENTS = ["claude", "codex", "opencode"] as const;
type Agent = (typeof AGENTS)[number];
const BUILTIN = "0.9.0";

async function fixture() {
  const store = await tempStore();
  cleanups.push(store.close);
  const folder = mkdtempSync(join(tmpdir(), "agent-moves-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const keys = generateKeyPairSync("ed25519");
  const { workspace, pair, queue } = await workspaceWithRunners(store.db);
  const runnerId = await pair("box", 4, null);
  await seed(store.db, (q) =>
    q.orm.insert(q.t.runnerAgentPolicy).values([
      { runnerId, agent: "codex" },
      { runnerId, agent: "opencode" },
    ]),
  );
  await bindFixtureAccounts(store.db, runnerId);
  const version = (runnerVersion: string) =>
    store.db.transaction((q) => recordRunnerHostStatusSteps(q, runnerId, { runnerVersion }, NOW));
  await version("0.1.150");
  const bundled = builtinAgentProviders();
  const clock = { t: NOW };
  let commands = 0;
  const generations = new Map<string, number>();

  /* Why: What Paws does at a start: load the stored packages and choose the copy for each agent. */
  async function restart(startPackages?: boolean) {
    const started = await startInstalledPlugins({
      store: store.db,
      folder,
      off: false,
      integrations: {},
    });
    const installed = keepBundledAgents(started, bundled, startPackages);
    const targets = agentPackageTargets(installed.agentPackages);
    const db = postgresDb(store.db.orm, undefined, undefined, undefined, () =>
      bundled.map(({ definition, label }) => ({
        id: definition.name,
        label,
        version: definition.implementationVersion,
        packageTarget: targets.get(definition.name),
      })),
    );
    const providers = [...installed.agentPackages.keys()];
    const work = createRunnerWork({
      store: db,
      keyId: "key",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
      now: () => clock.t,
      providerPilot: {
        approved: installed.agentPackages,
        forWorkspace: () => ({
          resolve: (id) => providers.find(({ definition }) => definition.name === id)!,
        }),
      },
    });
    let reported: RunnerInstalledAgent[] = [];
    const send = (rows?: RunnerInstalledAgent[]) =>
      work.heartbeat(
        ...([runnerId, 4, {}, undefined, undefined, undefined, rows] as const),
        ...([undefined, undefined, undefined, undefined] as const),
        ...([{ protocol: 3, bindings: [] as never[] }, undefined] as const),
        // Why: A runner names what it supports only in a heartbeat that names its agents.
        ...([rows !== undefined, rows !== undefined] as const),
      );
    /* Why: A runner that reports the same outcome for every package that Paws sends. */
    async function beat(status: "current" | "failed" | "installing" | "silent" = "current") {
      const own = AGENTS.map((agent) => ({
        agent,
        version: BUILTIN,
        status: "current" as const,
      }));
      const { agents = [] } = await send(own);
      const packages = agents.flatMap((target) =>
        "implementation" in target && target.implementation && status !== "silent"
          ? {
              agent: target.agent,
              version: target.version,
              status,
              target: target.id,
              implementation: target.implementation,
              ...(status === "failed" ? { error: "npm refused it" } : {}),
            }
          : [],
      );
      reported = [...packages, ...own];
      await send(reported);
      return packages.map(({ agent }) => agent);
    }

    /* Why: One turn as the runner sees it. Returns the package it starts, or null for the built-in copy. */
    async function turn(runId: string, agent: Agent, type: "run" | "review" | "probe" = "run") {
      const id = `command-${++commands}`;
      const [binding] = await db.run((q) =>
        runnerAgentBindingsSteps(q, { workspaceId: workspace.id, runnerId, agent }),
      );
      const common = {
        id,
        runnerId,
        workspaceId: workspace.id,
        issuedAt: clock.t,
        expiresAt: clock.t + 600_000,
        profile: { agent, model: null },
        account: { accountId: binding!.binding.accountId, bindingId: binding!.binding.id },
      };
      const generation = (generations.get(runId) ?? 0) + 1;
      if (type === "probe") await work.enqueue({ ...common, type });
      else {
        await work.assign({
          ...common,
          type,
          runId,
          itemId: items.get(runId)!,
          generation,
          repository: { id: REPOSITORY, baseSha: "a".repeat(40) },
          prompt: "Work",
        });
      }
      const sent = await work.commands(runnerId, {
        providerLaunch: true,
        pluginPrograms: true,
        agentImplementations: true,
      });
      const results = sent.map((envelope) =>
        verifyRunnerCommand(envelope, {
          trustedKeys: new Map([["key", keys.publicKey]]),
          runnerId,
          workspaceId: workspace.id,
          now: clock.t,
          accountBindings: new Set([binding!.binding.id]),
          providerBindings: [],
          installedPrograms: reported,
          claimCommand: () => true,
        }),
      );
      const mine = results.find((result) => result.ok && result.command.id === id);
      if (!mine?.ok) throw new Error(`not delivered: ${JSON.stringify(results)}`);
      if (type !== "probe") {
        await db.transaction(function* (q) {
          yield* endRunnerWorkSteps(q, runId, generation, clock.t);
          const done = { runId, generation, commandId: id, runnerId, at: clock.t };
          yield* confirmRunnerWorkTeardownSteps(q, done);
        });
        generations.set(runId, generation);
      }
      return commandAgentPackage(mine.command)?.implementation?.package ?? null;
    }
    return { db, work, beat, send, turn, installed };
  }

  const items = new Map<string, string>();
  async function newRun(paws: Awaited<ReturnType<typeof restart>>, name: string, agent: Agent) {
    await queue(name);
    const { run } = await beginImplementRun(store.db, name, NOW);
    items.set(run.id, name);
    await paws.db.transaction((q) =>
      saveRunProfileSteps(
        q,
        run.id,
        {
          profiles: { implementer: { agent, model: null } },
          agentCopies: agentCopies(q, workspace.id),
        },
        NOW,
      ),
    );
    return run.id;
  }
  const saved = async (runId: string) =>
    ((await store.db.run((q) => getRunProfileSteps(q, runId))) as { agentCopies?: unknown })
      .agentCopies;
  const ids = { runnerId, workspaceId: workspace.id };
  return { store: store.db, restart, newRun, saved, version, clock, ...ids };
}

const detail = ({ installed }: { installed: Parameters<typeof installedPluginChecks>[0] }) =>
  installedPluginChecks(installed).map((check) => check.detail);
const ours = (agent: string) => `@pmdroid/paws-plugin-${agent}`;

test("installed agent packages start work only when every supported runner can install them", async () => {
  expect(runnersInstallAgentPackages([0, 1, 9])).toBe(false);
  expect(runnersInstallAgentPackages([0, 1, 149])).toBe(false);
  expect(runnersInstallAgentPackages([0, 1, 150])).toBe(true);
  expect(runnersInstallAgentPackages([0, 2, 0])).toBe(true);

  const { store, restart, newRun, saved, version } = await fixture();
  await installPackagedPlugin(store, "claude");
  const off = await restart(false);
  expect(detail(off)).toEqual(["Version 1.1.0 can start. Paws uses its own copy, version 1.0.0."]);
  expect(await off.beat()).toEqual([]);
  const run = await newRun(off, "off", "claude");
  expect(await off.turn(run, "claude")).toBeNull();
  expect(await saved(run)).toMatchObject({ claude: { kind: "builtin", version: "1.0.0" } });

  const on = await restart(true);
  expect(detail(on)).toEqual(["Version 1.1.0 is running."]);
  await version("0.1.148");
  expect(await on.beat()).toEqual([]);
  await version("0.1.150");
  expect(await on.beat()).toEqual(["claude"]);
});

test("after an install and a restart new runs start the packages, and earlier runs stay on their copy", async () => {
  const { store, restart, newRun, saved } = await fixture();
  let paws = await restart(true);
  await paws.beat();
  const before = await newRun(paws, "before", "codex");
  expect(await paws.turn(before, "codex")).toBeNull();
  const unmarked = await newRun(paws, "unmarked", "claude");
  await store.transaction((q) =>
    saveRunProfileSteps(q, unmarked, { profiles: { implementer: { agent: "claude" } } }, NOW),
  );

  for (const agent of AGENTS) await installPackagedPlugin(store, agent);
  await paws.beat();
  const running = await newRun(paws, "installed", "codex");
  expect(await paws.turn(running, "codex")).toBeNull();

  // Why: Paws can stop at any point of the move. Starting twice must end in the same state.
  await restart(true);
  paws = await restart(true);
  expect((await paws.beat()).toSorted()).toEqual([...AGENTS]);
  for (const agent of AGENTS) {
    const run = await newRun(paws, `new-${agent}`, agent);
    expect(await paws.turn(run, agent)).toBe(ours(agent));
    expect(await paws.turn(run, agent)).toBe(ours(agent));
    expect(await paws.turn(run, "codex", "review")).toBe(ours("codex"));
    expect(await saved(run)).toMatchObject({
      [agent]: { kind: "package", package: ours(agent), version: "1.1.0" },
    });
  }
  expect(await paws.turn(before, "codex", "probe")).toBe(ours("codex"));
  for (const run of [before, running]) {
    expect(await paws.turn(run, "codex")).toBeNull();
    expect(await paws.turn(run, "claude", "review")).toBeNull();
  }
  expect(await paws.turn(unmarked, "claude")).toBeNull();
});

test("a runner that is still installing the package waits, and one that can't install it uses the copy in Paws", async () => {
  const { store, restart, newRun, saved, runnerId, workspaceId } = await fixture();
  await installPackagedPlugin(store, "opencode");
  const paws = await restart(true);
  const run = await newRun(paws, "waits", "opencode");
  const pin = () => paws.db.run((q) => runnerAgentPinSteps(q, workspaceId, runnerId, "opencode"));
  const refusal = async () => {
    const seen = await paws.db.run((q) =>
      eligibleRunnersSteps(q, {
        workspaceId,
        teamId: "TEAM",
        ownerUserId: null,
        agent: "opencode",
        purpose: "work",
        now: NOW,
      }),
    );
    return seen.find(({ id }) => id === runnerId)!.reason;
  };
  await paws.beat("installing");
  expect(await pin()).toBeNull();
  expect(await refusal()).toBe("agent-installing");
  await expect(paws.turn(run, "opencode")).rejects.toThrow("Waiting for the runner");
  expect(await saved(run)).toMatchObject({ opencode: { kind: "package" } });

  await paws.beat("failed");
  expect(await pin()).toContain(BUILTIN);
  expect(await refusal()).toBe("issue-vm");
  expect(await paws.turn(run, "opencode")).toBeNull();
  expect(await saved(run)).toMatchObject({ opencode: { kind: "builtin", version: "1.0.0" } });

  await paws.beat();
  expect(await pin()).not.toContain(BUILTIN);
  expect(await paws.turn(run, "opencode")).toBeNull();
});

test.each(["silent", "installing", "without an installer"] as const)(
  "after 15 minutes without an outcome (%s) work uses the copy in Paws, also after a restart",
  async (report) => {
    const { store, restart, newRun, saved, runnerId, clock } = await fixture();
    let paws = await restart(true);
    const beat = () => (report === "without an installer" ? paws.send() : paws.beat(report));
    await beat();
    await installPackagedPlugin(store, "codex");
    paws = await restart(true);
    const current = report === "without an installer" ? null : BUILTIN;
    const codex = async () =>
      (await listRunnerAgents(paws.db, runnerId)).find(({ agent }) => agent === "codex");
    const pass = async (minutes: number) => {
      for (let i = 0; i < minutes * 2; i++) {
        await beat();
        clock.t += 30_000;
      }
    };
    const run = await newRun(paws, "waits", "codex");
    const gone = { runnerId, agent: "gone", version: "1.0.0", status: "current", reportedAt: NOW };
    await seed(store, (q) => q.orm.insert(q.t.runnerAgent).values(gone));
    await beat();
    expect(await codex()).toMatchObject({
      current,
      pending: { status: "installing", plugin: true },
    });
    // Why: Time without the runner or without Paws is not time for the install.
    clock.t += 60 * 60_000;
    await paws.db.transaction((q) => touchRunnerSeenSteps(q, runnerId, clock.t));
    await pass(14);
    paws = await restart(true);
    await beat();
    await expect(paws.turn(run, "codex")).rejects.toThrow("Waiting for the runner");

    paws = await restart(true);
    await pass(1);
    await beat();
    expect(await codex()).toMatchObject({
      current,
      pending: { status: "failed", error: expect.stringContaining("15 minutes"), plugin: true },
    });
    expect(await paws.turn(run, "codex")).toBeNull();
    expect(await saved(run)).toMatchObject({ codex: { kind: "builtin", version: "1.0.0" } });

    await paws.beat();
    await paws.send();
    expect((await listRunnerAgents(paws.db, runnerId)).map((row) => row.current)).toEqual([
      "0.9.0",
      expect.any(String),
      "0.9.0",
    ]);
    expect((await codex())?.pending).toBeNull();
    expect(await paws.turn(run, "codex")).toBeNull();
    expect(await paws.turn(await newRun(paws, "later", "codex"), "codex")).toBe(ours("codex"));
  },
);

test.each([0, 1, 2, 3, 4, 5])(
  "a restart after step %i of the move ends in the same state, and so does the way back",
  async (stop) => {
    const { store, restart, newRun, runnerId, workspaceId } = await fixture();
    /* Why: Accounts, sign-ins, choices, prices and settings stay as they are. */
    const kept = () =>
      store.run(function* (q) {
        const tables = [
          q.t.agentAccount,
          q.t.agentAccountBinding,
          q.t.agentAccountCredential,
          q.t.runnerAgentPolicy,
          q.t.modelPrice,
          q.t.setting,
        ];
        const rows: unknown[] = [];
        for (const table of tables) rows.push(yield* q.all(q.orm.select().from(table)));
        return rows;
      });
    const price = { inputMicros: 5, cachedReadMicros: 1, outputMicros: 25 };
    await seed(
      store,
      (q) =>
        q.orm.insert(q.t.modelPrice).values({ workspaceId, agent: "codex", model: "m", ...price }),
      (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ enabled: 0 })
          .where(eq(q.t.agentAccount.agent, "opencode")),
      (q) => q.orm.insert(q.t.setting).values({ key: "choice", value: "codex", updatedAt: NOW }),
    );
    let paws = await restart(true);
    await paws.beat();
    const earlier = await newRun(paws, "earlier", "codex");
    expect(await paws.turn(earlier, "codex")).toBeNull();
    const before = await kept();

    const steps = [
      ...AGENTS.map((agent) => () => installPackagedPlugin(store, agent)),
      async () => void (paws = await restart(true)),
      () => paws.beat("installing"),
      () => paws.beat(),
    ];
    for (const [step, run] of steps.entries()) {
      await run();
      if (step === stop) paws = await restart(true);
    }
    await paws.beat();
    const moved = await newRun(paws, "moved", "claude");
    expect(await paws.turn(moved, "claude")).toBe(ours("claude"));
    expect(await paws.turn(moved, "codex", "review")).toBe(ours("codex"));
    expect(await paws.turn(earlier, "codex")).toBeNull();
    expect(await kept()).toEqual(before);

    for (const [step, agent] of AGENTS.entries()) {
      await store.transaction((q) => deletePluginPackageSteps(q, ours(agent)));
      if (step === stop % 3) paws = await restart(true);
    }
    paws = await restart(true);
    expect(await paws.beat()).toEqual([]);
    expect(await paws.turn(moved, "claude")).toBeNull();
    expect(await paws.turn(await newRun(paws, "back", "codex"), "codex")).toBeNull();
    expect(await kept()).toEqual(before);
    expect((await listRunnerAgents(paws.db, runnerId)).map(({ pending }) => pending)).toEqual([
      null,
      null,
      null,
    ]);
  },
);

test("a removed or broken package gives way to the copy in Paws, for its runs too", async () => {
  const { store, restart, newRun, saved } = await fixture();
  await installPackagedPlugin(store, "claude");
  await installPackagedPlugin(store, "codex");
  let paws = await restart(true);
  await paws.beat();
  const runs = [await newRun(paws, "one", "claude"), await newRun(paws, "two", "codex")] as const;
  expect(await paws.turn(runs[0], "claude")).toBe(ours("claude"));
  expect(await paws.turn(runs[1], "codex")).toBe(ours("codex"));

  await seed(
    store,
    (q) => q.orm.delete(q.t.pluginPackage).where(eq(q.t.pluginPackage.package, ours("claude"))),
    (q) => q.orm.update(q.t.pluginPackage).set({ code: Buffer.from("broken") }),
  );
  expect(await store.run(pluginPackagesSteps)).toHaveLength(1);
  paws = await restart(true);
  expect(detail(paws)[0]).toEndWith("Paws uses its own copy, version 1.0.0.");
  expect(await paws.beat()).toEqual([]);
  expect(await paws.turn(runs[0], "claude")).toBeNull();
  expect(await paws.turn(runs[1], "codex")).toBeNull();
  expect(await saved(runs[1])).toMatchObject({ codex: { kind: "builtin", version: "1.0.0" } });
});

test("an agent that comes from its package gets no version from the catalog", async () => {
  const { store, restart, runnerId, workspaceId } = await fixture();
  await installPackagedPlugin(store, "codex");
  const paws = await restart(true);
  await paws.beat();
  await expect(
    paws.db.run((q) =>
      requestRunnerAgentUpdateSteps(q, {
        id: "update",
        workspaceId,
        userId: "owner",
        now: NOW,
        runnerId,
        agent: "codex",
        version: "9.0.0",
        catalogPackages: () => {
          throw new Error("The catalog was asked.");
        },
      }),
    ),
  ).rejects.toThrow("comes from its installed plugin");
});
