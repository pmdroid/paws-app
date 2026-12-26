import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  issueVmPhaseSteps,
  createFakeIssueVmDriver,
  createIssueVmLifecycle,
  createIssueVmReplacer,
  issueVmPlacementSteps,
  requestIssueVmAwakeSteps,
} from "../src/issue-vm";
import {
  latestItemIssueVmSteps,
  postgresDb,
  recordRunnerAgentsSteps,
  setIssueVmRunnerSteps,
  setIssueVmWantSteps,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { createFakeAgentProvider } from "../src/plugins";
import type { RunnerInstalledAgent } from "../src/runner-protocol";
import { createRunnerWork, providerProgramPin } from "../src/runner-work";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const AGENT = "sample-agent";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function world(packaged = false) {
  const opened = await tempStore();
  closers.push(opened.close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(opened.db);
  const runnerId = await pair("vm", 1, null);
  await queue("item");
  const provider = createFakeAgentProvider(AGENT, "plugin");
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
    agent: AGENT,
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
  const implementation = {
    kind: "package" as const,
    package: "@pmdroid/paws-plugin-sample",
    version: "3.0.0",
    sha256: "a".repeat(64),
  };
  const packageTarget = { ...provider.program, id: program!.id, implementation };
  const row = {
    ...{ id: AGENT, label: provider.label, version: "1.0.0" },
    ...(packaged ? { packageTarget } : { program }),
  };
  const db = postgresDb(
    opened.db.orm,
    () => new Map([[AGENT, provider.label]]),
    undefined,
    undefined,
    () => [row],
  );
  const lines: string[] = [];
  closers.push(setJournalSink((line) => lines.push(line)));
  const clock = { t: NOW };
  const vm = async () => (await db.run((q) => latestItemIssueVmSteps(q, "item")))!;
  const report = (rows: RunnerInstalledAgent[]) =>
    db.transaction((q) => recordRunnerAgentsSteps(q, runnerId, rows, clock.t));
  const driver = createFakeIssueVmDriver();
  driver.aroundNext("create", async (run) => {
    await run();
    const { id } = await vm();
    await db.transaction((q) => setIssueVmRunnerSteps(q, { id, runnerId }));
  });
  await db.transaction((q) =>
    requestIssueVmAwakeSteps(q, {
      workspaceId: workspace.id,
      itemId: "item",
      memberUserId: userId,
      provider: "host",
      spec: { vcpus: 2, memoryGb: 4, diskGb: 20, packages: [], probeAgent: AGENT },
      now: clock.t,
    }),
  );
  let polls = 0;
  let onPoll: (poll: number) => unknown = () => undefined;
  const open = () =>
    createIssueVmLifecycle(db, {
      drivers: { host: driver },
      now: () => clock.t,
      wait: async (ms) => {
        clock.t += ms;
        await onPoll(++polls);
      },
    });
  const lifecycle = open();
  const start = (poll: typeof onPoll) => {
    onPoll = poll;
    return lifecycle.sweep();
  };
  const phase = async () => {
    const latest = await vm();
    return db.run((q) => issueVmPhaseSteps(q, latest, clock.t));
  };
  const place = async () => {
    const own = { workspaceId: workspace.id, itemId: "item", memberUserId: userId, now: clock.t };
    const ask = { ...own, repository: { kind: "none" }, providers: ["host"] } as const;
    const placed = await db.run((q) => issueVmPlacementSteps(q, { ...ask, probeAgent: AGENT }));
    return "wait" in placed && placed.wait;
  };
  const paid = async () => {
    const rows = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
    return rows.map((one) => (one.endedAt ?? clock.t) - one.startedAt);
  };
  const sleep = async () => {
    const { id } = await vm();
    await db.transaction((q) => setIssueVmWantSteps(q, { id, want: "asleep" }));
  };
  const replace = () =>
    createIssueVmReplacer(db, { drivers: { host: driver }, now: () => clock.t }).sweep();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-agent-ready-"));
  closers.push(() => rmSync(secretsDir, { recursive: true }));
  const work = createRunnerWork({
    store: db,
    secretsDir,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => clock.t,
    providerPilot: {
      credentials: { refresh: () => Promise.reject(new Error("no sign-in here")) },
      forWorkspace: () => ({ resolve: () => provider }),
    },
  });
  const no = undefined;
  const beat = async (agents: RunnerInstalledAgent[]) =>
    (await work.heartbeat(runnerId, 1, {}, no, no, no, agents, no, no, no, no, no, no, true))
      .agents ?? [];
  return {
    ...{
      vm,
      report,
      open,
      lifecycle,
      start,
      phase,
      beat,
      place,
      paid,
      sleep,
      replace,
      clock,
      lines,
    },
    target: program!.id,
  };
}

const installed = (target?: string): RunnerInstalledAgent => ({
  agent: AGENT,
  status: "current",
  version: target ? "2.0.0" : "1.9.0",
  ...(target && { target }),
});
const failed = (target: string): RunnerInstalledAgent => ({
  agent: AGENT,
  status: "failed",
  version: "2.0.0",
  error: "the registry didn't answer",
  target,
});

test.each([
  ["no agent", []],
  ["an old built-in agent", [installed()]],
])("a new VM with %s starts only once the item's agent is installed", async (_, before) => {
  const w = await world();
  await w.report(before);
  const seen: unknown[] = [];
  await w.start(async (poll) => {
    seen.push([(await w.vm()).state, (await w.phase())?.detail]);
    if (poll === 3) await w.report([installed(w.target)]);
  });
  expect(seen).toEqual(Array(3).fill(["creating", "Installing sample-agent 2.0.0"]));
  expect((await w.vm()).state).toBe("awake");
  expect(w.lines.filter((line) => line.startsWith("issue_vm_agent_ready"))).toEqual([
    expect.stringContaining("ms=6000"),
  ]);
});

test("a failed download is tried again on the same VM, and the VM starts after it", async () => {
  const w = await world();
  const sent: { on: boolean; at: number }[] = [];
  const reasons = new Set<string | null | undefined>();
  let rows: RunnerInstalledAgent[] = [];
  await w.start(async () => {
    const targets = await w.beat(rows);
    const on = targets.some((target) => target.agent === AGENT);
    if (sent.at(-1)?.on !== on) sent.push({ on, at: w.clock.t });
    if (!on) rows = [];
    else if (sent.length === 1) rows = [failed(w.target)];
    else rows = [installed(w.target)];
    reasons.add((await w.phase())?.detail);
  });
  expect(sent.map((one) => one.on)).toEqual([true, false, true]);
  // Why: The installer reads the request a few seconds after it changes.
  expect(sent[2]!.at - sent[1]!.at).toBe(30_000);
  expect([...reasons]).toEqual([
    "Installing sample-agent 2.0.0",
    "Could not install sample-agent 2.0.0, trying again: the registry didn't answer",
    null,
  ]);
  expect((await w.vm()).state).toBe("awake");
  expect((await w.beat([failed(w.target)])).length).toBe(1);
  w.clock.t += 130_000;
  expect((await w.beat([failed(w.target)])).length).toBe(1);
});

test("an agent that can't be installed fails the VM at its start limit with the reason", async () => {
  const w = await world();
  const seen = new Set<unknown>();
  await w.start(async () => {
    await w.report([failed(w.target)]);
    seen.add((await w.phase())?.detail);
    seen.add(await w.place());
  });
  const reason = "ould not install sample-agent 2.0.0, trying again: the registry didn't answer";
  expect([...seen]).toEqual([`C${reason}`, `Waiting for its issue VM: c${reason}`]);
  expect(w.clock.t - NOW).toBeLessThanOrEqual(15 * 60_000);
  expect(await w.vm()).toMatchObject({
    state: "failed",
    failure: expect.stringContaining("the registry didn't answer"),
  });
  expect((await w.paid())[0]).toBeGreaterThan(14 * 60_000);
  expect(await w.replace()).toMatchObject([{ outcome: "not_needed", oldDeleted: true }]);
});

test.each([
  ["sleeps once its agent is installed", installed, "asleep"],
  ["fails when its agent can't be installed", failed, "failed"],
])("a new VM that has to sleep meanwhile %s", async (_, outcome, state) => {
  const w = await world();
  await w.start(async (poll) => {
    if (poll === 1) await w.sleep();
    if (poll === 3) await w.report([outcome(w.target)]);
  });
  expect(await w.vm()).toMatchObject({ state, want: "asleep" });
  expect(w.clock.t - NOW).toBe(6_000);
});

test.each([
  ["is installed", installed],
  ["can't be installed", failed],
])("a new VM starts once the package of an agent in Paws %s", async (_, outcome) => {
  const w = await world(true);
  await w.report([installed()]);
  const seen: unknown[] = [];
  await w.start(async (poll) => {
    seen.push((await w.phase())?.detail);
    if (poll === 2) await w.report([outcome(w.target)]);
  });
  expect(seen).toEqual(Array(2).fill("Installing sample-agent 2.0.0"));
  expect((await w.vm()).state).toBe("awake");
});

test("a VM whose agent also ships with Paws is kept when its package takes too long", async () => {
  const w = await world(true);
  await w.start(() => w.report([installed()]));
  expect(w.clock.t - NOW).toBeGreaterThan(14 * 60_000);
  expect((await w.vm()).state).toBe("awake");
  expect(w.lines).toContainEqual(expect.stringContaining("issue_vm_agent_late"));

  const stopped = await world(true);
  await stopped.start(() => stopped.lifecycle.stop());
  await stopped.open().sweep();
  expect((await stopped.vm()).state).toBe("awake");
});

test("a restart of Paws while the agent is missing replaces the VM", async () => {
  const w = await world();
  await w.start(() => w.lifecycle.stop());
  expect(await w.vm()).toMatchObject({ state: "unknown", operation: "create" });
  await w.open().sweep();
  expect(await w.vm()).toMatchObject({ state: "failed", failure: "Paws stopped during create" });
  expect(await w.replace()).toMatchObject([{ outcome: "replaced" }]);
  expect(await w.paid()).toHaveLength(1);
});
