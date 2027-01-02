import { fakeAgent } from "./plugin-sources";
import { factsOf } from "./agent-facts";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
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
  type NewVmRunner,
} from "../src/issue-vm";
import { createIssueVmDeleter } from "../src/issue-vm/delete";
import {
  placeAndReportIssueVmSteps,
  type IssueVmPlacementState,
} from "../src/loop/issue-vm-placement";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  latestItemIssueVmSteps,
  listJobs,
  postgresDb,
  recordRunnerAgentsSteps,
  recordRunnerSignInsSteps,
  setIssueVmRunnerSteps,
  setIssueVmWantSteps,
  syncSteps,
  type Q,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { createFakeAgentProvider } from "../src/plugins";
import { readAgentList, type RunnerInstalledAgent } from "../src/runner-protocol";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { createRunnerWork, providerProgramPin } from "../src/runner-work";
import { tempStore } from "./pglite";
import { CURRENT_RUNNER_RELEASE, seed, withoutForeignKeys } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";
import { workspaceSettings } from "./plugin-values";
import { declaredProgram } from "./agent-package";
import { listing } from "./vm-providers";

const AGENT = "sample-agent";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function world(agent: string = AGENT) {
  const opened = await tempStore();
  closers.push(opened.close);
  const { pair, queue, workspace, userId } = await workspaceWithRunners(opened.db);
  const runnerId = await pair("vm");
  await queue("item");
  const provider = fakeAgent(AGENT, "plugin");
  provider.definition = {
    ...provider.definition,
    settings: workspaceSettings(),
  };
  const declare = (id: string, version = "2.0.0") => ({
    ...provider,
    program: declaredProgram(id, version, true),
  });
  // Why: The VM is made for the first agent. The others follow it on the list.
  const ids = [...new Set([agent, "another-agent", AGENT])];
  const plugins = new Map(ids.map((id) => [id, declare(id)]));
  const known = () =>
    [...plugins].map(([id, plugin]) => ({
      ...{ id, label: id, version: "1.0.0" },
      ...providerProgramPin(plugin),
    }));
  const db = postgresDb(
    opened.db.orm,
    () => factsOf(...ids.map((id) => createFakeAgentProvider(id))),
    undefined,
    undefined,
    known,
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
      spec: { vcpus: 2, memoryGb: 4, diskGb: 20, packages: [], probeAgent: agent },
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
    const ask = { ...own, repository: listing("host"), providers: ["host"] } as const;
    const placed = await db.run((q) => issueVmPlacementSteps(q, { ...ask, probeAgent: AGENT }));
    return "wait" in placed && placed.wait;
  };
  const paid = async () => {
    const rows = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
    return rows.map((one) => (one.endedAt ?? clock.t) - one.startedAt);
  };
  const sleep = async () => {
    const { id } = await vm();
    await db.transaction((q) => setIssueVmWantSteps(q, { id, want: "asleep", now: clock.t }));
    await db.run((q) => recordRunnerSignInsSteps(q, runnerId, [], clock.t));
  };
  const replace = () =>
    createIssueVmReplacer(db, { drivers: { host: driver }, now: () => clock.t }).sweep();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-agent-ready-"));
  closers.push(() => rmSync(secretsDir, { recursive: true }));
  const work = createRunnerWork({
    store: db,
    secretsDir,
    eventKey: Buffer.alloc(32, 7),
    now: () => clock.t,
    providerPilot: {
      credentials: { refresh: () => Promise.reject(new Error("no sign-in here")) },
      forWorkspace: () => ({ resolve: () => provider }),
    },
  });
  const no = undefined;
  const beat = async (agents: RunnerInstalledAgent[]) =>
    (await work.heartbeat(runnerId, {}, no, agents)).agents;
  const nextTurn = (implementer: string, reviewer = implementer, runner?: NewVmRunner) =>
    db.transaction((q) =>
      placeAndReportIssueVmSteps(
        {
          now: () => clock.t,
          repositoryAdmissions: new Map(),
          options: {
            issueVmRunner: () => runner ?? null,
            issueVm: (tx: Q, itemId: string, now: number) =>
              issueVmPlacementSteps(tx, {
                ...{ workspaceId: workspace.id, memberUserId: userId, itemId, now },
                ...{ repository: listing("host"), providers: ["host"] },
              }),
          },
          admissionProfilesSteps: () =>
            syncSteps(() => ({
              implementer: { agent: implementer, model: null },
              reviewer: { agent: reviewer, model: null },
            })),
        } as unknown as IssueVmPlacementState,
        q,
        "item",
      ),
    );
  const deleter = createIssueVmDeleter(db, { drivers: { host: driver }, now: () => clock.t });
  const occupy = async (leaseUntil: number) => {
    await withoutForeignKeys(opened.db);
    const row = { runId: "run", runnerId, workspaceId: workspace.id, leaseUntil };
    await seed(opened.db, (q) =>
      q.orm
        .insert(q.t.runnerWork)
        .values({ ...row, generation: 1, runnerFence: 0, commandId: "command" }),
    );
  };
  const scheduler = async (runAt?: number) => {
    if (runAt !== undefined)
      await enqueueJob(opened.db, {
        queue: JOB_KIND.schedulerTick,
        payload: {},
        runAt,
        now: clock.t,
      });
    return (await listJobs(opened.db)).find((job) => job.queue === JOB_KIND.schedulerTick)?.runAt;
  };
  const verdict = async () => {
    const asked = { itemId: "item", agent: AGENT, now: clock.t };
    const found = await db.run((q) => itemRunnerVerdictsSteps(q, db, asked));
    return found?.runners.find(({ id }) => id === runnerId);
  };
  const finish = () =>
    seed(opened.db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "item")),
    );
  return {
    ...{
      nextTurn,
      finish,
      verdict,
      scheduler,
      occupy,
      deleter,
      runnerId,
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
    target: providerProgramPin(plugins.get(agent)!).program!.id,
    update: () => plugins.set(agent, declare(agent, "3.0.0")),
    install: (id: string) => plugins.set(id, declare(id)),
  };
}

const installed = (target?: string, agent: string = AGENT): RunnerInstalledAgent => ({
  agent,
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
  expect(seen).toEqual(Array(3).fill(["creating", "Installing Sample agent 2.0.0"]));
  expect((await w.vm()).state).toBe("awake");
  expect(w.lines.filter((line) => line.startsWith("issue_vm_agent_ready"))).toEqual([
    expect.stringContaining("ms=6000"),
  ]);
});

test("a starting VM's wait never goes back, and work starts as soon as the VM is awake", async () => {
  const w = await world();
  const tick = w.clock.t + 60 * 60_000;
  const seen: unknown[] = [];
  await w.scheduler(tick);
  await w.start(async (poll) => {
    if (poll === 2) await w.report([installed(w.target)]);
    seen.push(await w.place());
    expect(await w.scheduler()).toBe(tick);
  });
  expect(seen).toEqual([
    "Waiting for its issue VM: installing Sample agent 2.0.0",
    "Waiting for its issue VM to finish starting",
  ]);
  expect((await w.vm()).state).toBe("awake");
  expect(await w.scheduler()).toBe(w.clock.t);
});

test("the runner of a VM that is being made gets the VM's own list, and none after that", async () => {
  const w = await world();
  const lists: (string | undefined)[] = [];
  const reasons = new Set<string | null | undefined>();
  await w.start(async (poll) => {
    if (poll === 2) w.update();
    const rows = poll === 1 ? [] : [poll < 4 ? failed(w.target) : installed(w.target)];
    lists.push(await w.beat(rows));
    reasons.add((await w.phase())?.detail);
  });
  expect(new Set(lists).size).toBe(1);
  expect(readAgentList(lists[0]!).map(({ agent, version }) => [agent, version])).toEqual([
    [AGENT, "2.0.0"],
    ["another-agent", "2.0.0"],
  ]);
  const { agentsSha256, state } = await w.vm();
  expect(createHash("sha256").update(lists[0]!).digest("hex")).toBe(agentsSha256!);
  expect([...reasons]).toEqual([
    "Installing Sample agent 2.0.0",
    "Could not install Sample agent 2.0.0, trying again: the registry didn't answer",
    null,
  ]);
  expect(state).toBe("awake");
  expect(await w.beat([installed(w.target)])).toBeUndefined();
});

test("an agent that can't be installed fails the VM at its start limit with the reason", async () => {
  const w = await world();
  const seen = new Set<unknown>();
  await w.start(async () => {
    await w.report([failed(w.target)]);
    seen.add((await w.phase())?.detail);
    seen.add(await w.place());
  });
  const reason = "ould not install Sample agent 2.0.0, trying again: the registry didn't answer";
  expect([...seen]).toEqual([`C${reason}`, `Waiting for its issue VM: c${reason}`]);
  expect(w.clock.t - NOW).toBeLessThanOrEqual(15 * 60_000);
  expect(await w.vm()).toMatchObject({
    state: "failed",
    failure: expect.stringContaining("the registry didn't answer"),
  });
  expect((await w.paid())[0]).toBeGreaterThan(14 * 60_000);
  expect(await w.replace()).toMatchObject([{ outcome: "not_needed", oldDeleted: true }]);
});

test("a runner still installing the agent is worth waiting for, one that failed isn't", async () => {
  const w = await world();
  const refused = async (rows: RunnerInstalledAgent[]) => {
    await w.report(rows);
    return w.verdict();
  };
  expect(await refused([])).toMatchObject({
    ...{ code: "installing", rejection: "Installing Sample agent 2.0.0" },
  });
  expect(await refused([failed(w.target)])).toMatchObject({ code: "other" });
  expect((await refused([installed(w.target)]))?.code).toBe("not_signed_in");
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

test.each(["claude", "codex", "opencode"])(
  "a new VM installs %s from its plugin first, before the other agents",
  async (agent) => {
    const w = await world(agent);
    let list: string | undefined;
    await w.start(async (poll) => {
      list ??= await w.beat([]);
      if (poll === 2) await w.report([installed(w.target, agent)]);
    });
    expect((await w.vm()).state).toBe("awake");
    expect(readAgentList(list!).map((target) => target.agent)[0]).toBe(agent);
    expect(readAgentList(list!)).toHaveLength(3);
  },
);

test("a restart of Paws while the agent is missing replaces the VM", async () => {
  const w = await world();
  await w.start(() => w.lifecycle.stop());
  expect(await w.vm()).toMatchObject({ state: "unknown", operation: "create" });
  await w.open().sweep();
  expect(await w.vm()).toMatchObject({ state: "failed", failure: "Paws stopped during create" });
  expect(await w.replace()).toMatchObject([{ outcome: "replaced" }]);
  expect(await w.paid()).toHaveLength(1);
});

test("a VM without the agent of the next turn is deleted once nothing runs on it", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  const ready = { runnerId: w.runnerId };
  w.update();
  expect(await w.nextTurn(AGENT, "another-agent")).toEqual(ready);
  expect(await w.nextTurn(AGENT, "not-installed-anywhere")).toEqual(ready);
  w.install("later-agent");
  await w.occupy(w.clock.t + 60_000);
  expect(await w.nextTurn(AGENT, "later-agent")).toEqual(ready);
  w.clock.t += 60 * 60_000;
  expect(await w.nextTurn(AGENT, "later-agent")).toEqual({
    wait: expect.any(String),
    why: { code: expect.any(String) },
  });
  expect(await w.vm()).toMatchObject({ state: "deleting" });
  expect(w.lines).toContain(
    `issue_vm_deleting vm=${(await w.vm()).id} item=item from=awake missing=later-agent`,
  );
});

test("deleting a sleeping VM with an older agent logs both versions", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  await w.sleep();
  await w.lifecycle.sweep();
  w.update();
  w.clock.t += 2 * 60 * 60_000;
  const { id } = await w.vm();
  expect(await w.deleter.claim()).toEqual([id]);
  expect(w.lines).toContain(
    `issue_vm_recycled vm=${id} reason=agent agent=${AGENT} had=2.0.0 current=3.0.0`,
  );
});

test("a VM on the runner that new VMs get is kept at its issue's next turn", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  const current = { version: CURRENT_RUNNER_RELEASE, since: w.clock.t + 1 };
  expect(await w.nextTurn(AGENT, AGENT, current)).toEqual({ runnerId: w.runnerId });
  expect(await w.vm()).toMatchObject({ state: "awake" });
  expect(w.lines.some((line) => line.startsWith("issue_vm_recycled"))).toBe(false);
});

test("a VM with an older runner is left alone while a turn runs on it, then replaced at its issue's next turn", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  const ready = { runnerId: w.runnerId };
  const newer = { version: "0.1.150", since: w.clock.t + 1 };
  await w.occupy(w.clock.t + 60_000);
  expect(await w.nextTurn(AGENT, AGENT, newer)).toEqual(ready);
  expect(await w.vm()).toMatchObject({ state: "awake" });
  w.clock.t += 60 * 60_000;
  expect(await w.nextTurn(AGENT, AGENT, newer)).toEqual({
    wait: expect.any(String),
    why: { code: expect.any(String) },
  });
  const { id, state } = await w.vm();
  expect(state).toBe("deleting");
  expect(w.lines).toContain(
    `issue_vm_deleting vm=${id} item=item from=awake runner=${CURRENT_RUNNER_RELEASE}`,
  );
  expect(w.lines).toContain(
    `issue_vm_recycled vm=${id} item=item reason=runner had=${CURRENT_RUNNER_RELEASE} current=0.1.150`,
  );
});

test("a sleeping VM with an older runner is replaced at its issue's next turn", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  await w.sleep();
  await w.lifecycle.sweep();
  expect(await w.vm()).toMatchObject({ state: "asleep" });
  const newer = { version: "0.1.150", since: w.clock.t + 1 };
  await w.nextTurn(AGENT, AGENT, newer);
  expect(await w.vm()).toMatchObject({ state: "deleting" });
});

test("a VM made after Paws moved to its runner is kept, so the issue doesn't get a new VM at every turn", async () => {
  const w = await world();
  const since = w.clock.t - 1;
  await w.start(() => w.report([installed(w.target)]));
  expect(await w.nextTurn(AGENT, AGENT, { version: "0.1.150", since })).toEqual({
    runnerId: w.runnerId,
  });
  expect(await w.vm()).toMatchObject({ state: "awake" });
});

test("a finished issue's VM is deleted at the next sweep, whatever its runner", async () => {
  const w = await world();
  await w.start(() => w.report([installed(w.target)]));
  await w.sleep();
  await w.lifecycle.sweep();
  await w.finish();
  const { id } = await w.vm();
  expect(await w.deleter.claim()).toEqual([id]);
  expect(w.lines).toContain(`issue_vm_deleting vm=${id} item=item from=asleep`);
});
