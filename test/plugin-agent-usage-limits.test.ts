import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAccountUsage } from "../src/agent-auth";
import { readAlerts } from "../src/alerts";
import { loadSettings, useMemorySettings, type ImplementerName } from "../src/config";
import { JOB_KIND } from "../src/core";
import { createCostsHandler } from "../src/costs";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  bindAgentAccountSteps,
  listOutbox,
  quotaCooldownLine,
  runnerVerdictsOnly,
  saveQueuePositions,
  createAgentAccountSteps,
  enqueueJobSteps,
  agentAccountOverviewSteps,
  postgresDb,
  type Db,
  providerUsageSteps,
  recordAgentUsageSteps,
  recordRunnerAgentsSteps,
  usageLimitLine,
  type RunnerAgentLimit,
} from "../src/db";
import { itemRunnersSteps } from "../src/loop/issue-vm-placement";
import { queueWaitingFor } from "../src/loop/queue-waiting-for";
import { noteQueued, type WaitNoteState } from "../src/loop/wait-notes";
import { createMetricsRecorder, recordQueueDepths } from "../src/metrics";
import { createFakeAgentProvider, type AgentUsageResult } from "../src/plugins";
import { bindingReadinessSteps, itemRunnerVerdictsSteps } from "../src/runner-placement";
import { RunnerResultSchema } from "../src/runner-protocol";
import { providerProgramPin } from "../src/runner-work";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const AGENT = "sample-agent";
const LABEL = "Sample agent";
const MINUTE = 60_000;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const window = (name: string, usedPercent: number, resetsAt: number | null = null) => ({
  window: name,
  usedPercent,
  resetsAt,
});

async function fixture() {
  const { db: plain, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "plugin-usage-"));
  cleanup.push(close, () => rmSync(secretsDir, { recursive: true, force: true }));
  const provider = createFakeAgentProvider(AGENT, "plugin");
  const pin = {
    name: "sample-program",
    version: "2.0.0",
    integrity: "sha512-" + "a".repeat(86) + "==",
  };
  provider.definition = {
    ...provider.definition,
    configSchema: { type: "object", properties: {} },
    configuration: { schemaVersion: 1, repoOverrideKeys: [] },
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
  const db = postgresDb(
    plain.orm,
    () => new Map([[AGENT, provider.label]]),
    undefined,
    undefined,
    () => [{ id: AGENT, label: provider.label, version: "1.0.0", program }],
  );
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const workspaceId = workspace.id;
  let at = NOW;
  let result: AgentUsageResult = { state: "ok", limits: [] };
  const seen: string[] = [];
  const usage = createAccountUsage({
    store: db,
    secretsDir,
    now: () => at,
    provider: (agent) =>
      agent === AGENT
        ? {
            ...provider,
            usage: async ({ files }) => {
              seen.push(...files.map(({ path }) => path));
              return result;
            },
          }
        : undefined,
  });
  const add = async (name: string, extraUsage = 0) => {
    const runnerId = await pair(name, 1, null);
    const bindingId = await db.transaction(function* (q) {
      const account = yield* createAgentAccountSteps(q, {
        ownerUserId: userId,
        workspaceId,
        agent: AGENT,
        label: name,
        now: NOW,
      });
      yield* q.exec(
        q.orm
          .update(q.t.agentAccount)
          .set({ auth: "subscription", signInMethod: "plan", extraUsage })
          .where(eq(q.t.agentAccount.id, account.id)),
      );
      yield* writeAgentCredentialSteps(q, secretsDir, {
        accountId: account.id,
        runnerId: null,
        version: 1,
        blob: JSON.stringify([{ path: `${name}.json`, data: "e30=" }]),
        now: NOW,
      });
      const { id } = yield* bindAgentAccountSteps(q, {
        userId,
        workspaceId,
        accountId: account.id,
        runnerId,
        now: NOW,
      });
      yield* recordRunnerAgentsSteps(
        q,
        runnerId,
        [{ agent: AGENT, status: "current", version: pin.version, target: program!.id }],
        NOW,
      );
      return { id, accountId: account.id };
    });
    return { runnerId, accountId: bindingId.accountId, bindingId: bindingId.id };
  };
  return {
    db,
    queue,
    workspaceId,
    userId,
    seen,
    add,
    /* Why: Each poll reads through the plugin, so the stored reading comes from its own reader. */
    async poll(accountId: string, now: number, limits: RunnerAgentLimit[]) {
      at = now;
      result = { state: "ok", limits };
      await usage.tick(accountId);
    },
    stored: (accountId: string) => db.run((q) => providerUsageSteps(q, accountId)),
    async ready(bindingId: string, now: number, model?: string) {
      await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: now }));
      return db.run((q) => bindingReadinessSteps(q, { bindingId, now, model }));
    },
  };
}

test("a plugin agent's own reader feeds meters, metrics, alerts and placement, and wakes waiting work", async () => {
  const s = await fixture();
  const { accountId, bindingId, runnerId } = await s.add("Plan");
  const resetsAt = NOW + 60 * MINUTE;
  const limits = [window("5-hour", 100, resetsAt), window("Weekly", 40)];
  const waiting = await s.db.transaction((q) =>
    enqueueJobSteps(q, {
      queue: JOB_KIND.resume,
      payload: { itemId: "waiting", usageLimitAgent: AGENT },
      runAt: resetsAt,
      now: NOW,
    }),
  );
  await s.poll(accountId, NOW, limits);
  expect(s.seen).toEqual(["Plan.json"]);

  const overview = await s.db.run((q) =>
    agentAccountOverviewSteps(q, s.workspaceId, NOW, s.userId),
  );
  expect(overview.find(({ id }) => id === accountId)).toMatchObject({
    agent: AGENT,
    usage: { limits, stale: false },
  });

  const recorder = createMetricsRecorder({ now: () => NOW });
  await recordQueueDepths(s.db, { recorder, now: NOW });
  expect(
    recorder
      .drain(Infinity)
      .filter(({ name }) => name === "agent.account.used_percent")
      .map(({ labels, gauge }) => [labels.agent, labels.account, labels.window, gauge]),
  ).toEqual([
    [AGENT, accountId, "5-hour", 100],
    [AGENT, accountId, "Weekly", 40],
  ]);

  const roles = { implementer: { agent: AGENT }, reviewer: { agent: "claude" } };
  const alerts = await readAlerts(s.db, NOW + 1, undefined, roles, s.workspaceId);
  const titles = alerts.filter(({ id }) => id.startsWith("agent_quota_")).map(({ title }) => title);
  expect(titles.toSorted()).toEqual([
    `All ${LABEL} implementer accounts are paused by quota`,
    `${LABEL} usage limit reached until Fri 15 Jan 09:00 UTC`,
  ]);

  expect(await s.ready(bindingId, NOW + 1)).toEqual({
    ready: false,
    reason: "exhausted",
    until: resetsAt + MINUTE,
  });
  await s.queue("item");
  const home = tempHome();
  const settings = useMemorySettings(home);
  cleanup.push(() => settings.release());
  const now = () => NOW + 1;
  const outcome = await s.db.run((q) =>
    itemRunnersSteps(
      {
        now,
        repositoryAdmissions: new Map(),
        *admissionProfilesSteps() {
          yield* [];
          return {
            implementer: { agent: AGENT as ImplementerName, model: null },
            reviewer: { agent: "claude", model: null },
          };
        },
      },
      q,
      "item",
      (tx, itemId, { agent }, at) => itemRunnerVerdictsSteps(tx, s.db, { itemId, agent, now: at }),
      loadSettings(home),
      new Map(),
    ),
  );
  const verdicts = runnerVerdictsOnly(outcome)!;
  expect(verdicts.runners.map(({ id }) => id)).toEqual([runnerId]);
  expect(quotaCooldownLine(verdicts)).toStartWith(`${LABEL} usage limit reached until`);
  const wait = queueWaitingFor(verdicts, false, "slots");
  expect(wait).toMatchObject({
    kind: "quota",
    agent: AGENT,
    agentLabel: LABEL,
    text: `${LABEL} usage limit reached`,
  });
  await seed(s.db, (q) => q.orm.update(q.t.workItem).set({ sessionKey: "session" }));
  await saveQueuePositions(
    s.db,
    ["item"],
    { busy: 1, total: 1 },
    NOW,
    undefined,
    new Map([["item", wait]]),
  );
  await noteQueued({ store: s.db, now, queueStartTimeoutHours: () => 24 } as WaitNoteState, [
    "item",
  ]);
  const notes = (await listOutbox(s.db)).map(({ payload }) => (payload as { body?: string }).body);
  expect(notes).toContainEqual(
    expect.stringContaining(`Queued. ${LABEL} usage limit reached until`),
  );

  const runAt = async () =>
    (
      await s.db.run((q) =>
        q.one(q.orm.select({ runAt: q.t.job.runAt }).from(q.t.job).where(eq(q.t.job.id, waiting!))),
      )
    )?.runAt;
  expect(await runAt()).toBe(resetsAt);
  const freed = NOW + 5 * MINUTE;
  await s.poll(accountId, freed, [window("5-hour", 0), window("Weekly", 40)]);
  expect(await runAt()).toBe(freed);
  expect(await s.ready(bindingId, freed + 1)).toMatchObject({ ready: true });
});

test("the usage limit line keeps a built-in agent's name and takes a plugin agent's label", () => {
  expect(usageLimitLine("codex", null)).toBe("Codex usage limit reached");
  expect(usageLimitLine(AGENT, null, LABEL)).toBe("Sample agent usage limit reached");
});

test.each(["Hourly", "5-hour", "Daily", "Weekly", "Monthly"])(
  "a plan with only a %s window takes work at 99% and waits for the reset at 100%",
  async (name) => {
    const s = await fixture();
    const { accountId, bindingId } = await s.add("Plan");
    const resetsAt = NOW + 30 * MINUTE;
    await s.poll(accountId, NOW, [window(name, 99, resetsAt)]);
    expect(JSON.parse((await s.stored(accountId))!.limitsJson!).limits).toEqual([
      window(name, 99, resetsAt),
    ]);
    expect(await s.ready(bindingId, NOW + 1)).toMatchObject({ ready: true });
    await s.poll(accountId, NOW + 2, [window(name, 100, resetsAt)]);
    expect(await s.ready(bindingId, resetsAt)).toMatchObject({ until: resetsAt + MINUTE });
    expect(await s.ready(bindingId, resetsAt + MINUTE)).toMatchObject({ ready: true });
  },
);

test("a custom window keeps its label and holds the account until a minute after its reset", async () => {
  const s = await fixture();
  const { accountId, bindingId } = await s.add("Plan");
  const limits = [window("90 minutes", 100, NOW + 17 * MINUTE)];
  await s.poll(accountId, NOW, limits);
  expect(JSON.parse((await s.stored(accountId))!.limitsJson!).limits).toEqual(limits);
  expect(await s.ready(bindingId, NOW + 17 * MINUTE)).toMatchObject({ reason: "exhausted" });
  expect(await s.ready(bindingId, NOW + 18 * MINUTE)).toMatchObject({ ready: true });
});

const SOON = NOW + 60 * MINUTE;
const LATER = NOW + 600 * MINUTE;
test.each([
  { short: 100, long: 40, resetsAt: SOON },
  { short: 40, long: 100, resetsAt: LATER },
  { short: 100, long: 100, resetsAt: LATER },
])("5-hour at $short% and weekly at $long% wait for the spent window", async (windows) => {
  const s = await fixture();
  const { accountId, bindingId } = await s.add("Plan");
  const limits = [window("5-hour", windows.short, SOON), window("Weekly", windows.long, LATER)];
  for (const [index, ordered] of [limits, limits.toReversed()].entries()) {
    await s.poll(accountId, NOW + index, ordered);
    expect(await s.ready(bindingId, windows.resetsAt)).toEqual({
      ready: false,
      reason: "exhausted",
      until: windows.resetsAt + MINUTE,
    });
    expect(await s.ready(bindingId, windows.resetsAt + MINUTE)).toMatchObject({ ready: true });
  }
});

test("a spent window without a reset time is checked again in five minutes", async () => {
  const s = await fixture();
  const { accountId, bindingId } = await s.add("Plan");
  await s.poll(accountId, NOW, [window("5-hour", 100, NOW + MINUTE), window("Weekly", 100)]);
  expect(await s.stored(accountId)).toMatchObject({
    resetsAt: null,
    nextCheckAt: NOW + 5 * MINUTE,
  });
  expect(await s.ready(bindingId, NOW + 3 * MINUTE)).toMatchObject({ reason: "exhausted" });
  await s.poll(accountId, NOW + 4 * MINUTE, [window("5-hour", 10), window("Weekly", 99)]);
  expect(await s.ready(bindingId, NOW + 4 * MINUTE + 1)).toMatchObject({ ready: true });
});

test("a runner reports up to four windows, and a poll stores five", async () => {
  const windows = (count: number, last = 10) =>
    Array.from({ length: count }, (_, i) =>
      window(`Window ${i + 1}`, i === count - 1 ? last : 10, NOW + 60 * MINUTE),
    );
  const accepts = (limits: unknown) =>
    RunnerResultSchema.shape.agentLimits.safeParse(limits).success;
  expect([undefined, windows(1), windows(4)].map(accepts)).toEqual([true, true, true]);
  expect([windows(0), windows(5)].map(accepts)).toEqual([false, false]);

  const s = await fixture();
  const { accountId, bindingId } = await s.add("Plan");
  await s.poll(accountId, NOW, windows(5, 100));
  expect(JSON.parse((await s.stored(accountId))!.limitsJson!).limits).toEqual(windows(5, 100));
  expect(await s.ready(bindingId, NOW + 1)).toMatchObject({ reason: "exhausted" });
});

test("a spent window of one model holds the account for every model unless extra usage is on", async () => {
  const s = await fixture();
  const spent = await s.add("Spent");
  const healthy = await s.add("Healthy");
  const limits = [window("Sonnet weekly", 100, LATER), window("Opus weekly", 20, LATER)];
  await s.poll(spent.accountId, NOW, limits);
  await s.poll(healthy.accountId, NOW, [window("Weekly", 20)]);
  const stored = await s.stored(spent.accountId);
  expect(JSON.parse(stored!.limitsJson!).limits).toEqual(limits);
  for (const model of ["sonnet", "opus"]) {
    expect(await s.ready(spent.bindingId, NOW + 1, model)).toMatchObject({ reason: "exhausted" });
    expect(await s.ready(healthy.bindingId, NOW + 1, model)).toMatchObject({ ready: true });
  }
  const extra = await s.add("Extra", 1);
  await s.poll(extra.accountId, NOW + 2, limits);
  for (const model of ["sonnet", "opus"])
    expect(await s.ready(extra.bindingId, NOW + 3, model)).toMatchObject({ ready: true });
});

test("the alert about repeated limits names a plugin agent, also after its plugin is gone", async () => {
  const s = await fixture();
  const { runnerId } = await s.add("Plan");
  await s.queue("item");
  await seed(s.db, (q) =>
    q.orm.insert(q.t.runnerExecutionUsage).values(
      ["first", "second"].map((commandId) => ({
        commandId,
        runnerId,
        ownerUserId: s.userId,
        itemId: "item",
        agent: AGENT,
        role: "implementer" as const,
        purpose: "work" as const,
        startedAt: NOW - 1_000,
        endedAt: NOW,
        outcome: "quota_exhausted",
      })),
    ),
  );
  const title = async (db: Db) =>
    (await readAlerts(db, NOW + 1, undefined, undefined, s.workspaceId)).find(
      ({ id }) => id === `agent_quota_stops:${AGENT}`,
    )?.title;
  expect(await title(s.db)).toStartWith(LABEL);
  expect(await title(postgresDb(s.db.orm, () => new Map()))).toStartWith(AGENT);
});

test("a plugin agent's turns are billed by its readings and shown on the Costs page by name", async () => {
  const s = await fixture();
  const { accountId } = await s.add("Plan", 1);
  const turn = (commandId: string, observedAt: number) =>
    s.db.run((q) =>
      recordAgentUsageSteps(q, () => undefined, {
        runId: "run",
        generation: 1,
        commandId,
        itemId: "item",
        workspaceId: s.workspaceId,
        repository: null,
        agent: AGENT,
        model: "sample",
        accountId,
        observedAt,
        usage: {
          tokens: { input: 10, output: 5, total: 15 },
          cost: { amount: 0.2, currency: "USD" },
        },
      }),
    );
  await turn("no-reading", NOW);
  await s.poll(accountId, NOW + 1, [window("Weekly", 99, LATER)]);
  await turn("below-limit", NOW + 2);
  await s.poll(accountId, NOW + 3, [window("Weekly", 100, LATER)]);
  await turn("spent", NOW + 4);
  const { agentUsage: u } = await s.db.run(function* (q) {
    yield* [];
    return q.t;
  });
  const rows = await s.db.run((q) =>
    q.all(q.orm.select({ id: u.commandId, billing: u.billing }).from(u).orderBy(u.observedAt)),
  );
  expect(rows.map(({ id, billing }) => [id, billing])).toEqual([
    ["no-reading", "included"],
    ["below-limit", "included"],
    ["spent", "extra_usage"],
  ]);

  const costs = createCostsHandler(s.db, () => NOW);
  const day = new Date(NOW).toISOString().slice(0, 10);
  const read = (query: string) =>
    costs(new Request(`http://paws.test/api/costs?from=${day}&to=${day}&group=agent${query}`), {
      workspaceId: s.workspaceId,
      userId: s.userId,
      role: "admin",
      authenticatedAt: NOW,
      teamIds: [],
    });
  for (const query of ["", `&agent=${AGENT}`])
    expect(await (await read(query)).json()).toMatchObject({
      entries: [
        {
          key: AGENT,
          label: LABEL,
          agent: { turns: 3, totalTokens: 45, costs: [{ micros: 600_000, paidMicros: 200_000 }] },
        },
      ],
    });
  expect(await (await read("&agent=codex")).json()).toMatchObject({ entries: [] });
  expect((await read("&agent=Not%20an%20agent")).status).toBe(400);
});
