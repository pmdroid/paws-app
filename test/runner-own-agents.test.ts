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
  listRunnerOverview,
  postgresDb,
  runnerAgentBindingsSteps,
  saveRunProfileSteps,
} from "../src/db";
import { startInstalledPlugins, takeOwnAgents } from "../src/plugin-packages";
import { groupPluginChecks, runningPlugins } from "../src/doctor";
import { commandAgentPackage, verifyRunnerCommand } from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp, providerProgramPin } from "../src/runner-work";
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
    expect(
      groupPluginChecks({ rows: [], plugins: runningPlugins(installed.starts) }).map(
        ({ detail }) => detail,
      ),
    ).toEqual(AGENTS.map(() => "Version 1.1.0 is running."));
    expect(started.agentProviders.map(({ program }) => program?.agent).toSorted()).toEqual([
      ...AGENTS,
    ]);
    expect(installed.ownAgents.flatMap(({ program }) => program ?? [])).toEqual([]);
    const db = postgresDb(
      store.db.orm,
      () => new Map(AGENTS.map((agent) => [agent, agent])),
      undefined,
      undefined,
      () =>
        installed.ownAgents.map((provider) => ({
          id: provider.definition.name,
          label: provider.label,
          version: provider.definition.implementationVersion,
          ...providerProgramPin(provider),
        })),
    );
    const work = createRunnerWork({
      store: db,
      keyId: "key",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
      now: () => clock,
      // Why: Even the packages as they were started, with their programs, must not reach a runner.
      providerPilot: {
        forWorkspace: () => ({
          resolve: (id: string) => started.agentProviders.find((p) => p.definition.name === id)!,
        }),
      },
    });
    const own = AGENTS.map((agent) => ({ agent, version: "0.9.0", status: "current" as const }));
    // Why: A runner that can install agent packages must not be told to install any.
    const answer = await work.heartbeat(
      ...([runnerId, 4, {}, undefined, undefined, undefined, own] as const),
      ...([undefined, undefined, undefined, undefined] as const),
      ...([{ protocol: 3, bindings: [] as never[] }, undefined, true] as const),
    );
    expect(answer.agents).toEqual([]);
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

test("a runner's list of agent versions is shown, and a malformed one is refused", async () => {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const { workspace, pair } = await workspaceWithRunners(db);
  const runnerId = await pair("box", 4, null);
  const work = createRunnerWork({
    store: db,
    keyId: "key",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => NOW,
  });
  const http = createRunnerWorkHttp(work);
  const heartbeat = async (body: unknown) =>
    (await http(
      new Request("https://runner.invalid/v1/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      runnerId,
    ))!;
  const reply = await heartbeat({
    agents: [
      { agent: "claude", version: "2.0.0", status: "current" },
      { agent: "codex", version: "0.9.0", status: "current" },
    ],
  });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toMatchObject({ agents: [] });
  for (const agent of [
    { agent: "../claude", version: "1.0.0", status: "current" },
    { agent: "claude", version: "../1", status: "current" },
    { agent: "claude", version: "1.0.0", status: "ready" },
    { agent: "claude", version: "1.0.0", status: "failed", error: "x".repeat(501) },
  ])
    expect((await heartbeat({ agents: [agent] })).status).toBe(403);
  const [runner] = await listRunnerOverview(db, workspace.id, NOW);
  expect(runner!.codingAgents).toEqual([
    { agent: "claude", current: "2.0.0", reportedAt: NOW },
    { agent: "codex", current: "0.9.0", reportedAt: NOW },
  ]);
});
