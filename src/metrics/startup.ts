import { startupHistorySteps, type Db, type StartupHistory, type StartupVmRow } from "../db";

export const STARTUP_PHASES = [
  "intake",
  "admission",
  "retries",
  "create",
  "boot",
  "packages",
  "runnerInstall",
  "connection",
  "wake",
  "dispatchQueue",
  "placement",
  "agentStart",
] as const;

export type StartupPhase = (typeof STARTUP_PHASES)[number];

export type StartupOutcome = "started" | "cancelled" | "timed_out" | "failed" | "waiting";

export type StartupRecord = {
  itemId: string;
  identifier: string;
  state: string;
  createdAt: number;
  receivedAt: number | null;
  acknowledgedAt: number | null;
  events: { at: number; event: string }[];
  vms: StartupVmRow[];
  runs: { createdAt: number; commandAt: number | null; firstEventAt: number | null }[];
};

export type StartupSample = {
  itemId: string;
  identifier: string;
  route: string;
  outcome: StartupOutcome;
  startedAt: number;
  firstTurnAt: number | null;
  totalMs: number | null;
  acknowledgementMs: number | null;
  phasesMs: Record<StartupPhase, number | null>;
  failedInstalls: number;
  vmRetries: number;
  dispatchRetries: number;
};

function attemptStart(vm: StartupVmRow): number {
  return vm.reusedAt ?? vm.createdAt;
}

function routeOf(vm: StartupVmRow | undefined): string {
  if (!vm) return "owner_runner";
  if (vm.reusedAt !== null) return `reused_vm/${vm.provider}`;
  if (vm.provider === "exe-dev" && vm.imageFallback !== null)
    return `cold_vm/exe-dev/${vm.imageFallback ? "image_fallback" : "image"}`;
  return `cold_vm/${vm.provider}`;
}

function failedAttempt(vm: StartupVmRow): boolean {
  return vm.state === "failed" || vm.failure !== null;
}

function outcomeOf(record: StartupRecord, firstTurnAt: number | null): StartupOutcome {
  if (firstTurnAt !== null) return "started";
  const names = new Set(record.events.map((event) => event.event));
  if (names.has("start_timed_out")) return "timed_out";
  if (names.has("cancel") || record.state === "cancelled") return "cancelled";
  if (names.has("run_failed") || record.state === "failed") return "failed";
  return "waiting";
}

export function reconstructStartup(record: StartupRecord): StartupSample {
  const turns = record.runs.flatMap((run) =>
    run.firstEventAt === null ? [] : [{ ...run, firstEventAt: run.firstEventAt }],
  );
  const turn = turns.reduce<(typeof turns)[number] | undefined>(
    (first, run) => (first === undefined || run.firstEventAt < first.firstEventAt ? run : first),
    undefined,
  );
  const firstTurnAt = turn?.firstEventAt ?? null;
  const before = (at: number) => firstTurnAt === null || at < firstTurnAt;
  const attempts = record.vms
    .filter((vm) => before(attemptStart(vm)))
    .toSorted((a, b) => attemptStart(a) - attemptStart(b));
  const serving = attempts.at(-1);
  const dispatches = record.events.filter(
    (event) => event.event === "dispatched" && before(event.at),
  );
  const startedAt = record.receivedAt ?? record.createdAt;
  const phasesMs = Object.fromEntries(STARTUP_PHASES.map((phase) => [phase, null])) as Record<
    StartupPhase,
    number | null
  >;
  const sample: StartupSample = {
    itemId: record.itemId,
    identifier: record.identifier,
    route: routeOf(serving),
    outcome: outcomeOf(record, firstTurnAt),
    startedAt,
    firstTurnAt,
    totalMs: firstTurnAt === null ? null : Math.max(0, firstTurnAt - startedAt),
    acknowledgementMs:
      record.receivedAt !== null && record.acknowledgedAt !== null
        ? Math.max(0, record.acknowledgedAt - record.receivedAt)
        : null,
    phasesMs,
    failedInstalls: attempts.filter(failedAttempt).length,
    vmRetries: Math.max(0, attempts.length - 1),
    dispatchRetries: Math.max(0, dispatches.length - 1),
  };
  if (firstTurnAt === null || turn === undefined) return sample;

  const marks: [StartupPhase, number | null][] = [
    ["intake", record.receivedAt],
    ["admission", record.createdAt],
  ];
  if (serving) {
    if (attempts.length > 1) marks.push(["retries", attemptStart(attempts[0]!)]);
    const servingStart = attemptStart(serving);
    const awake = serving.awakeAt.find((at) => at >= servingStart) ?? null;
    if (serving.reusedAt !== null) marks.push(["wake", serving.reusedAt]);
    else
      marks.push(
        ["create", serving.createdAt],
        ["boot", serving.providerVmAt],
        ["packages", serving.packagesAt],
        ["runnerInstall", serving.tokenMintedAt],
        ["connection", serving.enrolledAt],
      );
    marks.push(["dispatchQueue", awake]);
  }
  marks.push(["placement", dispatches.at(-1)?.at ?? null], ["agentStart", turn.commandAt]);

  let previous = startedAt;
  const placed = marks.flatMap(([phase, at]) => {
    if (at === null) return [];
    previous = Math.min(firstTurnAt, Math.max(previous, at));
    return [{ phase, at: previous }];
  });
  placed.forEach(({ phase, at }, index) => {
    phasesMs[phase] = (placed[index + 1]?.at ?? firstTurnAt) - at;
  });
  return sample;
}

function quantile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const at = (sorted.length - 1) * p;
  const low = sorted[Math.floor(at)]!;
  return Math.round(low + (sorted[Math.ceil(at)]! - low) * (at - Math.floor(at)));
}

function distribution(values: readonly (number | null)[]) {
  const present = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  return {
    count: present.length,
    missing: values.length - present.length,
    p50Ms: quantile(present, 0.5),
    p95Ms: quantile(present, 0.95),
  };
}

export function summarizeStartup(samples: readonly StartupSample[]) {
  const routes = [...Map.groupBy(samples, (sample) => sample.route)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, rows]) => {
      const started = rows.filter((row) => row.outcome === "started");
      const outcomes = (outcome: StartupOutcome) =>
        rows.filter((row) => row.outcome === outcome).length;
      const sum = (key: "failedInstalls" | "vmRetries" | "dispatchRetries") =>
        rows.reduce((total, row) => total + row[key], 0);
      return {
        route,
        starts: rows.length,
        started: started.length,
        totalMs: distribution(started.map((row) => row.totalMs)),
        acknowledgementMs: distribution(rows.map((row) => row.acknowledgementMs)),
        phasesMs: Object.fromEntries(
          STARTUP_PHASES.map((phase) => [
            phase,
            distribution(started.map((row) => row.phasesMs[phase])),
          ]),
        ) as Record<StartupPhase, ReturnType<typeof distribution>>,
        cancelled: outcomes("cancelled"),
        timedOut: outcomes("timed_out"),
        failed: outcomes("failed"),
        waiting: outcomes("waiting"),
        failedInstalls: sum("failedInstalls"),
        vmRetries: sum("vmRetries"),
        dispatchRetries: sum("dispatchRetries"),
      };
    });
  return { routes };
}

export function startupRecords(history: StartupHistory): StartupRecord[] {
  const bySession = (rows: { sessionId: string; at: number }[]) =>
    new Map(rows.map((row) => [row.sessionId, row.at]));
  const received = bySession(history.received);
  const acknowledged = bySession(history.acknowledged);
  const commands = new Map(history.commands.map((row) => [row.runId, row.at]));
  const firstEvents = new Map(history.firstEvents.map((row) => [row.runId, row.at]));
  return history.items.map((item) => ({
    itemId: item.id,
    identifier: item.identifier,
    state: item.state,
    createdAt: item.createdAt,
    receivedAt: item.sessionKey ? (received.get(item.sessionKey) ?? null) : null,
    acknowledgedAt: item.sessionKey ? (acknowledged.get(item.sessionKey) ?? null) : null,
    events: history.events.filter((event) => event.itemId === item.id),
    vms: history.vms.filter((vm) => vm.itemId === item.id),
    runs: history.runs
      .filter((run) => run.itemId === item.id)
      .map((run) => ({
        createdAt: run.createdAt,
        commandAt: commands.get(run.id) ?? null,
        firstEventAt: firstEvents.get(run.id) ?? null,
      })),
  }));
}

const SLOWEST = 10;

export async function readStartupTimes(db: Db, window: { from: number; to: number }) {
  const history = await db.run((q) => startupHistorySteps(q, window));
  const samples = startupRecords(history).map(reconstructStartup);
  const slowest = samples
    .filter((sample) => sample.totalMs !== null)
    .sort((a, b) => b.totalMs! - a.totalMs!)
    .slice(0, SLOWEST);
  const unfinished = samples.filter(
    (sample) => sample.outcome !== "started" && sample.outcome !== "waiting",
  );
  return { ...summarizeStartup(samples), slowest, unfinished };
}
