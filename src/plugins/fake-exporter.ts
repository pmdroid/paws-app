import { PLUGIN_API_VERSION, type CostExportBatch, type CostValue, type Exporter } from "./api";

export type FakeExporter = Exporter & {
  costs: NonNullable<Exporter["costs"]>;
  received: {
    costs: (Omit<CostExportBatch, "rows" | "send" | "signal"> & { rows: CostValue[][] })[];
  };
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
    received: { costs: [] },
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
  };
  return fake;
}
