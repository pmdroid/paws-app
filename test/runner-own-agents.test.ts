import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginImplementRun,
  confirmRunnerWorkTeardownSteps,
  endRunnerWorkSteps,
  listRunnerAgents,
  postgresDb,
  runnerAgentBindingsSteps,
  saveRunProfileSteps,
} from "../src/db";
import {
  installedPluginChecks,
  startInstalledPlugins,
  takeOwnAgents,
} from "../src/plugin-packages";
import { commandAgentPackage, verifyRunnerCommand } from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { installPackagedPlugin } from "./packaged-plugin";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { ownAgents } from "./plugin-sources";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const AGENTS = ["claude", "codex", "opencode"] as const;
type Agent = (typeof AGENTS)[number];

test("an installed Claude, Codex or OpenCode plugin starts the copy its runner came with", async () => {
  const store = await tempStore();
  cleanups.push(store.close);
  const folder = mkdtempSync(join(tmpdir(), "own-agents-"));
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
  for (const agent of AGENTS) await installPackagedPlugin(store.db, agent);
  await queue("one");
  const { run } = await beginImplementRun(store.db, "one", NOW);
  let generation = 0;
  let commands = 0;
  let clock = NOW;

  for (const start of ["first", "again"]) {
    const started = await startInstalledPlugins({ store: store.db, folder, off: false });
    const installed = takeOwnAgents(started, ownAgents());
    expect(installedPluginChecks(installed).map(({ detail }) => detail)).toEqual(
      AGENTS.map(() => "Version 1.1.0 is running."),
    );
    const db = postgresDb(store.db.orm, undefined, undefined, undefined, () =>
      ownAgents().map(({ definition, label }) => ({
        id: definition.name,
        label,
        version: definition.implementationVersion,
      })),
    );
    const work = createRunnerWork({
      store: db,
      keyId: "key",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
      now: () => clock,
    });
    const own = AGENTS.map((agent) => ({ agent, version: "0.9.0", status: "current" as const }));
    // Why: A runner that can install agent packages must not be told to install any.
    const answer = await work.heartbeat(
      ...([runnerId, 4, {}, undefined, undefined, undefined, own] as const),
      ...([undefined, undefined, undefined, undefined] as const),
      ...([{ protocol: 3, bindings: [] as never[] }, undefined, true] as const),
    );
    expect(answer.agents ?? []).toEqual([]);
    expect(
      (await listRunnerAgents(db, runnerId)).map(({ agent, current }) => [agent, current]),
    ).toEqual(AGENTS.map((agent) => [agent, "0.9.0"]));

    const turn = async (agent: Agent, type: "run" | "review" | "probe") => {
      const id = `command-${++commands}`;
      const [binding] = await db.run((q) =>
        runnerAgentBindingsSteps(q, { workspaceId: workspace.id, runnerId, agent }),
      );
      const common = {
        id,
        runnerId,
        workspaceId: workspace.id,
        issuedAt: clock,
        expiresAt: clock + 600_000,
        profile: { agent, model: null },
        account: { accountId: binding!.binding.accountId, bindingId: binding!.binding.id },
      };
      if (type === "probe") await work.enqueue({ ...common, type });
      else
        await work.assign({
          ...common,
          type,
          runId: run.id,
          itemId: "one",
          generation: ++generation,
          repository: { id: REPOSITORY, baseSha: "a".repeat(40) },
          prompt: "Work",
        });
      const sent = await work.commands(runnerId, { providerLaunch: true, pluginPrograms: true });
      const mine = sent
        .map((envelope) =>
          verifyRunnerCommand(envelope, {
            trustedKeys: new Map([["key", keys.publicKey]]),
            runnerId,
            workspaceId: workspace.id,
            now: clock,
            accountBindings: new Set([binding!.binding.id]),
            providerBindings: [],
            installedPrograms: own,
            claimCommand: () => true,
          }),
        )
        .find((result) => result.ok && result.command.id === id);
      if (!mine?.ok) throw new Error(`${start}: ${agent} ${type} was not delivered`);
      // Why: Paws sends one probe at a time. This one runs out before the next.
      if (type === "probe") clock += 600_001;
      else
        await db.transaction(function* (q) {
          const done = { runId: run.id, generation, commandId: id, runnerId, at: clock };
          yield* endRunnerWorkSteps(q, run.id, generation, clock);
          yield* confirmRunnerWorkTeardownSteps(q, done);
        });
      return commandAgentPackage(mine.command);
    };
    for (const agent of AGENTS) {
      await db.transaction((q) =>
        saveRunProfileSteps(q, run.id, { profiles: { implementer: { agent, model: null } } }, NOW),
      );
      for (const type of ["run", "review", "probe"] as const)
        expect(await turn(agent, type)).toBeUndefined();
    }
  }
});
