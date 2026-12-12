import { describe, expect, test } from "bun:test";
import type { StartupVmRow } from "../src/db";
import {
  STARTUP_PHASES,
  reconstructStartup,
  summarizeStartup,
  type StartupRecord,
} from "../src/metrics";
import { handleMetricsRequest } from "../src/settings";
import { describeSharedPglite, insertWorkItemSteps, seed } from "./pglite-fixtures";

const S = 1_000;
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const at = (seconds: number) => T0 + seconds * S;

function vm(overrides: Partial<StartupVmRow>): StartupVmRow {
  return {
    provider: "exe-dev",
    state: "awake",
    createdAt: at(0),
    failure: null,
    providerVmAt: null,
    imageFallback: null,
    packagesAt: null,
    tokenMintedAt: null,
    enrolledAt: null,
    reusedAt: null,
    awakeAt: [],
    ...overrides,
  };
}

function record(overrides: Partial<StartupRecord>): StartupRecord {
  return {
    state: "running",
    createdAt: at(2),
    receivedAt: at(0),
    acknowledgedAt: at(1),
    events: [],
    vms: [],
    runs: [],
    ...overrides,
  };
}

function sumOfPhases(phases: Record<string, number | null>): number {
  return Object.values(phases).reduce<number>((sum, ms) => sum + (ms ?? 0), 0);
}

describe("reconstructStartup", () => {
  test("a cold VM after a failed install splits receipt to first turn without double counting", () => {
    const failed = vm({
      state: "failed",
      failure: "runner install failed",
      createdAt: at(5),
      providerVmAt: at(20),
      tokenMintedAt: at(25),
    });
    const serving = vm({
      createdAt: at(60),
      providerVmAt: at(75),
      imageFallback: true,
      packagesAt: at(75),
      tokenMintedAt: at(110),
      enrolledAt: at(150),
      awakeAt: [at(160)],
    });
    const sample = reconstructStartup(
      record({
        vms: [serving, failed],
        events: [
          { at: at(170), event: "dispatched" },
          { at: at(400), event: "dispatched" },
        ],
        runs: [
          { createdAt: at(170), commandAt: at(180), firstEventAt: at(200) },
          { createdAt: at(400), commandAt: at(401), firstEventAt: at(402) },
        ],
      }),
    );
    expect(sample.route).toBe("cold_vm/exe-dev/image_fallback");
    expect(sample.outcome).toBe("started");
    expect(sample.totalMs).toBe(200 * S);
    expect(sample.acknowledgementMs).toBe(1 * S);
    expect(sample.phasesMs).toEqual({
      intake: 2 * S,
      admission: 3 * S,
      retries: 55 * S,
      create: 15 * S,
      boot: 0,
      packages: 35 * S,
      runnerInstall: 40 * S,
      connection: 10 * S,
      wake: null,
      dispatchQueue: 10 * S,
      placement: 10 * S,
      agentStart: 20 * S,
    });
    expect(sumOfPhases(sample.phasesMs)).toBe(sample.totalMs!);
    expect(sample.failedInstalls).toBe(1);
    expect(sample.vmRetries).toBe(1);
    expect(sample.dispatchRetries).toBe(0);
  });

  test("a reused VM records its wake and leaves the create phases missing", () => {
    const sample = reconstructStartup(
      record({
        vms: [vm({ createdAt: at(-9000), reusedAt: at(4), awakeAt: [at(-9000), at(47)] })],
        events: [{ at: at(50), event: "dispatched" }],
        runs: [{ createdAt: at(50), commandAt: at(52), firstEventAt: at(60) }],
      }),
    );
    expect(sample.route).toBe("reused_vm/exe-dev");
    expect(sample.phasesMs.wake).toBe(43 * S);
    expect(sample.phasesMs.create).toBeNull();
    expect(sample.phasesMs.runnerInstall).toBeNull();
    expect(sumOfPhases(sample.phasesMs)).toBe(60 * S);
  });

  test("an owner runner counts queueing as admission and clamps out-of-order marks to zero", () => {
    const sample = reconstructStartup(
      record({
        receivedAt: null,
        acknowledgedAt: null,
        events: [
          { at: at(3), event: "dispatched" },
          { at: at(30), event: "dispatched" },
        ],
        runs: [
          { createdAt: at(3), commandAt: null, firstEventAt: null },
          { createdAt: at(30), commandAt: at(29), firstEventAt: at(40) },
        ],
      }),
    );
    expect(sample.route).toBe("owner_runner");
    expect(sample.startedAt).toBe(at(2));
    expect(sample.phasesMs.intake).toBeNull();
    expect(sample.acknowledgementMs).toBeNull();
    expect(sample.phasesMs.admission).toBe(28 * S);
    expect(sample.phasesMs.placement).toBe(0);
    expect(sample.phasesMs.agentStart).toBe(10 * S);
    expect(sample.dispatchRetries).toBe(1);
    expect(sumOfPhases(sample.phasesMs)).toBe(38 * S);
  });

  test("starts without a turn keep their outcome and no durations", () => {
    const cancelled = reconstructStartup(
      record({ state: "cancelled", events: [{ at: at(9), event: "cancel" }] }),
    );
    const timedOut = reconstructStartup(
      record({
        state: "failed",
        vms: [vm({ state: "failed", failure: "boom" })],
        events: [{ at: at(9), event: "start_timed_out" }],
      }),
    );
    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.totalMs).toBeNull();
    expect(Object.values(cancelled.phasesMs).every((ms) => ms === null)).toBe(true);
    expect(timedOut.outcome).toBe("timed_out");
    expect(timedOut.failedInstalls).toBe(1);
  });
});

describe("summarizeStartup", () => {
  test("reports counts, median and p95 by route, missing phases and failed starts separately", () => {
    const started = [10, 20, 30, 40, 100].map((seconds) =>
      reconstructStartup(
        record({
          runs: [{ createdAt: at(2), commandAt: null, firstEventAt: at(seconds) }],
        }),
      ),
    );
    const cancelled = reconstructStartup(
      record({ state: "cancelled", events: [{ at: at(5), event: "cancel" }] }),
    );
    const [owner] = summarizeStartup([...started, cancelled]).routes;
    expect(owner!.route).toBe("owner_runner");
    expect(owner!.starts).toBe(6);
    expect(owner!.started).toBe(5);
    expect(owner!.cancelled).toBe(1);
    expect(owner!.totalMs).toEqual({ count: 5, missing: 0, p50Ms: 30 * S, p95Ms: 88 * S });
    expect(owner!.phasesMs.agentStart).toEqual({ count: 0, missing: 5, p50Ms: null, p95Ms: null });
    expect(owner!.phasesMs.intake.count).toBe(5);
    expect(Object.keys(owner!.phasesMs)).toEqual([...STARTUP_PHASES]);
  });
});

describeSharedPglite((db) => {
  test("the stages endpoint reconstructs startup from stored rows", async () => {
    const session = "session-1";
    await db().run(function* (q) {
      yield* insertWorkItemSteps(q, "PAS-1", at(2));
      yield* q.exec(q.orm.update(q.t.workItem).set({ sessionKey: session }));
    });
    await seed(
      db(),
      (q) =>
        q.orm.insert(q.t.inboxEvent).values({
          dedupeKey: "d0",
          source: "webhook",
          action: "created",
          sessionId: session,
          updatedAtMs: at(-3600),
          payload: {},
          receivedAt: at(-3600),
        }),
      (q) =>
        q.orm.insert(q.t.outbox).values({
          target: "linear",
          op: "activity",
          orderingKey: session,
          idempotencyKey: "ack0",
          payload: {},
          createdAt: at(-3600),
          sentAt: at(-3599),
          status: "sent",
        }),
      (q) =>
        q.orm.insert(q.t.workItemRepository).values({
          itemId: "PAS-1",
          owner: "acme",
          repo: "app",
          remoteUrl: "https://github.com/acme/app",
        }),
      (q) =>
        q.orm.insert(q.t.inboxEvent).values({
          dedupeKey: "d1",
          source: "webhook",
          action: "created",
          sessionId: session,
          updatedAtMs: at(0),
          payload: {},
          receivedAt: at(0),
        }),
      (q) =>
        q.orm.insert(q.t.outbox).values({
          target: "linear",
          op: "activity",
          orderingKey: session,
          idempotencyKey: "ack",
          payload: {},
          createdAt: at(0),
          sentAt: at(1),
          status: "sent",
        }),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: "VM1",
          workspaceId: "w",
          itemId: "PAS-1",
          memberUserId: "u",
          provider: "exe-dev",
          state: "awake",
          createdAt: at(4),
          stateAt: at(40),
          providerVmAt: at(10),
          imageFallback: false,
          tokenMintedAt: at(12),
        }),
      (q) =>
        q.orm.insert(q.t.runnerEnrollment).values({
          id: "e1",
          tokenHash: "h",
          workspaceId: "w",
          userId: "u",
          name: "paws-vm-vm1",
          expiresAt: at(999),
          usedAt: at(30),
          issueVmId: "VM1",
        }),
      (q) =>
        q.orm.insert(q.t.issueVmAwake).values({ id: "a1", issueVmId: "VM1", startedAt: at(40) }),
      (q) =>
        q.orm.insert(q.t.workItemEvent).values({
          itemId: "PAS-1",
          version: 1,
          at: at(45),
          fromState: "queued",
          toState: "running",
          event: "dispatched",
        }),
      (q) =>
        q.orm.insert(q.t.run).values({
          id: "run1",
          itemId: "PAS-1",
          kind: "implement",
          agent: "claude",
          status: "active",
          createdAt: at(45),
          updatedAt: at(45),
        }),
      (q) =>
        q.orm.insert(q.t.runnerCommand).values({
          id: "c1",
          runnerId: "r1",
          runId: "run1",
          kind: "run",
          envelope: {},
          expiresAt: at(999),
          acknowledgedAt: at(50),
        }),
      (q) =>
        q.orm.insert(q.t.runnerEvent).values({
          runId: "run1",
          generation: 1,
          sequence: 1,
          payload: {},
          receivedAt: at(58),
        }),
    );
    const read = async (repository: string) => {
      const response = await handleMetricsRequest(
        new Request(
          `http://127.0.0.1:8787/api/metrics/stages?startup=1&repository=${repository}&from=${at(-60)}&to=${at(600)}`,
        ),
        { store: db(), now: at(600) },
      );
      expect(response!.status).toBe(200);
      return ((await response!.json()) as { startup: ReturnType<typeof summarizeStartup> }).startup;
    };
    const [route] = (await read("acme/app")).routes;
    expect(route!.route).toBe("cold_vm/exe-dev/image");
    expect(route!.started).toBe(1);
    expect(route!.totalMs.p50Ms).toBe(58 * S);
    expect(route!.acknowledgementMs.p50Ms).toBe(1 * S);
    expect(
      Object.fromEntries(Object.entries(route!.phasesMs).map(([phase, d]) => [phase, d.p50Ms])),
    ).toMatchObject({
      intake: 2 * S,
      admission: 2 * S,
      create: 6 * S,
      boot: 2 * S,
      packages: null,
      runnerInstall: 18 * S,
      connection: 10 * S,
      dispatchQueue: 5 * S,
      placement: 5 * S,
      agentStart: 8 * S,
    });
    expect((await read("acme/other")).routes).toEqual([]);
  });
});
