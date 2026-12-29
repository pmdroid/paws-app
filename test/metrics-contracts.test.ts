import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { metricContracts as routes } from "../src/settings";
import { STARTUP_PHASES } from "../src/metrics";

test("metric series preserve histogram buckets and slow query details", async () => {
  const point = {
    at: 1,
    count: 1,
    sum: 2,
    max: 2,
    gauge: null,
    p50: 2,
    p95: 2,
    p99: 2,
    atMostMs: { "10": 1 },
  };
  const series = [{ name: "http.request", labels: { method: "GET" }, points: [point] }];
  const slowestDatabaseCalls = [{ site: "list", calls: 1, totalMs: 2, p95Ms: 2 }];
  const body = { from: 0, to: 60_000, step: "minute", series, slowestDatabaseCalls };
  expect(await send(routes.metrics, 200, body).json()).toEqual(body);
});
test("stage reports keep optional startup timings and open Closeout episodes", async () => {
  const stagesMs = { queued: 1, running: 2, verifying: 3, awaitingInput: 4, mergeQueue: 5 };
  const mergeWaitMs = { review: 2, githubQueue: 2, unclassified: 1 };
  const total = { stagesMs, mergeWaitMs, waitingForPersonMs: 4, turns: 1, closeoutRounds: 1 };
  const repository = "team/project";
  const itemId = "work";
  const items = [
    {
      ...total,
      itemId,
      identifier: "P-1",
      title: "Build",
      state: "running",
      repository,
      waitingForPerson: [{ questionId: "q", reason: null, ms: 4 }],
    },
  ];
  const slowestCheck = { checkId: "test", medianMs: 3 };
  const checks = [{ ...slowestCheck, runs: 1, failures: 0, timeouts: 0, p95Ms: 3, waitedP95Ms: 0 }];
  const repositories = [
    {
      repository,
      issues: 1,
      merged: 0,
      medianTotalMs: 15,
      medianStagesMs: stagesMs,
      medianMergeWaitMs: mergeWaitMs,
      medianWaitingForPersonMs: 4,
      avgCloseoutRounds: 1,
      avgTurns: 1,
      checkRuns: 1,
      checkFailures: 0,
      checkTimeouts: 0,
      slowestCheck,
    },
  ];
  const open = [{ itemId, eventId: 1, turnEndedAt: 16, ageMs: 4, executing: true }];
  const closeoutLatency = {
    count: 0,
    p50Ms: null,
    p95Ms: null,
    overheadP50Ms: null,
    checkP50Ms: null,
    open,
  };
  const timing = { count: 1, missing: 0, p50Ms: 1, p95Ms: 1 };
  const phasesMs = Object.fromEntries(STARTUP_PHASES.map((phase) => [phase, timing]));
  const startup = {
    routes: [
      {
        route: "owner_runner",
        starts: 1,
        started: 1,
        totalMs: timing,
        acknowledgementMs: timing,
        phasesMs,
        cancelled: 0,
        timedOut: 0,
        failed: 0,
        waiting: 0,
        failedInstalls: 0,
        vmRetries: 0,
        dispatchRetries: 0,
      },
    ],
  };
  const body = { from: 0, to: 20, items, total, checks, repositories, closeoutLatency, startup };
  expect(await send(routes.stages, 200, body).json()).toEqual(body);
});
