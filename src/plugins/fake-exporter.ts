import {
  PLUGIN_API_VERSION,
  type CostExportBatch,
  type CostValue,
  type Exporter,
  type ItemTrace,
  type MetricMinute,
  type MonitoringConnection,
  type MonitoringLog,
  type MonitoringResult,
  type MonitoringSignal,
} from "./api";

export type FakeExporter = Exporter & {
  costs: NonNullable<Exporter["costs"]>;
  monitoring: NonNullable<Exporter["monitoring"]>;
  received: {
    costs: (Omit<CostExportBatch, "rows" | "send" | "signal"> & { rows: CostValue[][] })[];
    metrics: MetricMinute[];
    logs: MonitoringLog[];
    alerts: MonitoringLog[];
    traces: ItemTrace[];
    checks: MonitoringConnection[];
  };
  answer: MonitoringResult;
  hang: boolean;
  sendNothing: boolean;
  stopped: boolean;
};

/* Security: Offline fixture. It keeps what it receives in memory and sends nothing. */
export function createFakeExporter(name = "fake-exporter"): FakeExporter {
  const fake: FakeExporter = {
    definition: {
      kind: "exporter",
      name,
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: [],
      configSchema: false,
    },
    received: { costs: [], metrics: [], logs: [], alerts: [], traces: [], checks: [] },
    answer: { ok: true },
    hang: false,
    sendNothing: false,
    stopped: false,
    costs: {
      extension: "json",
      async export({ table, workspaceId, day, columns, rows, signal, send }) {
        if (fake.hang)
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        const collected: CostValue[][] = [];
        try {
          for await (const row of rows) collected.push([...row]);
        } finally {
          fake.stopped = signal.aborted && collected.length === 0;
        }
        fake.received.costs.push({ table, workspaceId, day, columns, rows: collected });
        if (fake.sendNothing) return;
        await send(
          new Blob([JSON.stringify(collected, (_, v) => (typeof v === "bigint" ? `${v}` : v))]),
        );
      },
    },
    monitoring: {
      async open({ onResult }) {
        const send = async (signal: MonitoringSignal, keep: () => unknown) => {
          if (fake.hang) return new Promise<boolean>(() => {});
          if (fake.answer.ok) keep();
          onResult(signal, fake.answer);
          return fake.answer.ok;
        };
        return {
          metrics: async (rows) => {
            await send("metrics", () => fake.received.metrics.push(...rows));
          },
          logs: async (records) => {
            await send("logs", () => fake.received.logs.push(...records));
          },
          alerts: (records) => send("logs", () => fake.received.alerts.push(...records)),
          trace: (item) => send("traces", () => fake.received.traces.push(item)),
          flush: async () => true,
          async close() {
            fake.stopped = true;
          },
        };
      },
      async check(connection) {
        if (fake.hang) return new Promise(() => {});
        fake.received.checks.push(connection);
        return fake.answer;
      },
    },
  };
  return fake;
}
