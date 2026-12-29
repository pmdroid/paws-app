import { TEST_AGENTS } from "./agent-facts";
import { runnerAgentRules } from "../src/plugins";
import { afterEach, expect, test } from "bun:test";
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
import { liveAgents, startInstalledPlugins } from "../src/plugin-packages";
import { groupPluginChecks, runningPlugins } from "../src/doctor";
import { checkRunnerCommand, RunnerCommandSchema } from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp, providerProgramPin } from "../src/runner-work";
import { installPackagedPlugin, packagedPluginVersion } from "./packaged-plugin";
import { bindFixtureAccounts, seed, shareIssueVmRunners } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { ownAgents } from "./plugin-sources";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const AGENTS = ["claude", "codex", "opencode"] as const;
type Agent = (typeof AGENTS)[number];

test("a job for Claude, Codex or OpenCode names the agent, and its runner starts the version it has", async () => {
  const store = await tempStore();
  cleanups.push(store.close);
  const folder = mkdtempSync(join(tmpdir(), "own-agents-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const { workspace, pair, queue } = await workspaceWithRunners(store.db);
  const runnerId = await pair("box", 4, null);
  await seed(store.db, (q) =>
    q.orm.insert(q.t.runnerAgentPolicy).values([
      { runnerId, agent: "codex" },
      { runnerId, agent: "opencode" },
    ]),
  );
  await bindFixtureAccounts(store.db, runnerId);
  await shareIssueVmRunners(store.db);
  for (const agent of AGENTS) await installPackagedPlugin(store.db, agent);
  await queue("one");
  const { run } = await beginImplementRun(store.db, "one", NOW);
  let generation = 0;
  let commands = 0;
  let clock = NOW;

  for (const start of ["first", "again"]) {
    const started = await startInstalledPlugins({ store: store.db, folder, off: false });
    const installed = liveAgents(started, { own: ownAgents() });
    expect(
      groupPluginChecks({ rows: [], plugins: runningPlugins(started.starts) }).map(
        ({ detail }) => detail,
      ),
    ).toEqual(AGENTS.map((agent) => `Version ${packagedPluginVersion(agent)} is running.`));
    expect(started.agentProviders.map(({ program }) => program?.agent).toSorted()).toEqual([
      ...AGENTS,
    ]);
    expect(installed.own.map(({ program }) => program?.agent).toSorted()).toEqual([...AGENTS]);
    let removed = false;
    const db = postgresDb(store.db.orm, TEST_AGENTS, undefined, undefined, (_id, assigned) =>
      (removed && !assigned ? [] : installed.own).map((provider) => ({
        id: provider.definition.name,
        label: provider.label,
        version: provider.definition.implementationVersion,
        ...providerProgramPin(provider),
      })),
    );
    const work = createRunnerWork({
      store: db,
      eventKey: Buffer.alloc(32, 7),
      now: () => clock,
      providerPilot: {
        forWorkspace: () => ({
          resolve: (id: string) => installed.find(id)!,
        }),
      },
    });
    const own = AGENTS.map((agent) => ({ agent, version: "0.9.0", status: "current" as const }));
    // Invariant: Only a runner of a VM that is being made gets a list of agents.
    const answer = await work.heartbeat(
      ...([runnerId, 4, {}, undefined, undefined, undefined, own] as const),
      ...([undefined, undefined, undefined, undefined] as const),
      ...([{ protocol: 3, bindings: [] as never[] }] as const),
    );
    expect(answer).not.toHaveProperty("agents");
    expect(
      (await listRunnerAgents(db, runnerId)).map(({ agent, version }) => [agent, version]),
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
      // Invariant: A turn that was assigned before its agent's plugin was removed is still delivered.
      removed = type !== "probe";
      const sent = await work.commands(runnerId, { providerLaunch: true });
      removed = false;
      const mine = sent
        .map((envelope) =>
          checkRunnerCommand(envelope, {
            agentRules: runnerAgentRules,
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
      // Security: The job carries no program, no package and no version of the agent.
      return Object.keys(RunnerCommandSchema.parse(mine.command)).filter((key) =>
        ["provider", "program", "version"].includes(key),
      );
    };
    for (const agent of AGENTS) {
      await db.transaction((q) =>
        saveRunProfileSteps(q, run.id, { profiles: { implementer: { agent, model: null } } }, NOW),
      );
      for (const type of ["run", "review", "probe"] as const)
        expect(await turn(agent, type)).toEqual([]);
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
      { agent: "codex", version: "0.9.0", status: "failed", error: "No such package" },
    ],
  });
  expect(reply.status).toBe(200);
  expect(await reply.json()).not.toHaveProperty("agents");
  for (const agent of [
    { agent: "../claude", version: "1.0.0", status: "current" },
    { agent: "claude", version: "../1", status: "current" },
    { agent: "claude", version: "1.0.0", status: "ready" },
    { agent: "claude", version: "1.0.0", status: "failed", error: "x".repeat(501) },
  ])
    expect((await heartbeat({ agents: [agent] })).status).toBe(403);
  const [runner] = await listRunnerOverview(db, workspace.id, NOW);
  expect(runner!.codingAgents).toEqual([
    {
      ...{ agent: "claude", name: "Claude", version: "2.0.0", status: "current" },
      ...{ error: null, reportedAt: NOW },
    },
    {
      ...{ agent: "codex", name: "Codex", version: "0.9.0", status: "failed" },
      ...{ error: "No such package", reportedAt: NOW },
    },
  ]);
});
