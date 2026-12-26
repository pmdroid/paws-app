import {
  costExportColumns,
  costExportInfraPageSteps,
  costExportUsagePageSteps,
  type CostExportInfraRow,
  type CostExportUsageRow,
  type Db,
} from "../db";
import type { CostColumn, CostTable, CostValue, Exporter } from "../plugins";

export const DAY_MS = 86_400_000;
export const COST_EXPORT_TIMEOUT_MS = 10 * 60_000;
export const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

function decimalCost(micros: bigint | null) {
  if (micros === null) return null;
  const absolute = micros < 0n ? -micros : micros;
  const digits = absolute.toString().padStart(7, "0");
  return `${micros < 0n ? "-" : ""}${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

async function* paginate<Row>(page: (after?: Row) => Promise<Row[]>) {
  let after: Row | undefined;
  for (;;) {
    const rows = await page(after);
    if (!rows.length) return;
    yield* rows;
    after = rows.at(-1);
  }
}

const types = { boolean: "boolean", number: "int64", bigint: "int64", string: "string" } as const;

function costColumns(table: CostTable) {
  const columns: (CostColumn & { property: string })[] = [];
  for (const [property, column] of Object.entries(costExportColumns[table])) {
    if (column.name.startsWith("cum_")) continue;
    const type = column.name === "day" ? "date" : types[column.dataType as keyof typeof types];
    columns.push({ property, name: column.name, type });
    if (property === "costMicros") columns.push({ property: "cost", name: "cost", type: "string" });
  }
  if (table === "infra_cost")
    columns.push({ property: "workspaceId", name: "workspace_id", type: "string" });
  return [...columns, { property: "exportedAt", name: "exported_at", type: "timestamp" as const }];
}

export async function exportCostFile(
  store: Db,
  exporter: Exporter,
  table: CostTable,
  workspaceId: string,
  time: number,
  exportedAt: number,
  upload: (file: Blob) => Promise<unknown>,
  timeoutMs = COST_EXPORT_TIMEOUT_MS,
) {
  const costs = exporter.costs;
  if (!costs) throw new Error(`Exporter "${exporter.definition.name}" does not export costs.`);
  const columns = costColumns(table);
  const day = dayString(time);
  const abort = new AbortController();
  const usage = paginate<CostExportUsageRow>((after) =>
    store.run((q) => costExportUsagePageSteps(q, workspaceId, time, time + DAY_MS, after?.id)),
  );
  const infra = paginate<CostExportInfraRow>((after) =>
    store.run((q) => costExportInfraPageSteps(q, workspaceId, day, after)),
  );
  let count = 0;
  let read = false;
  let sent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire = () => {};
  const expired = new Promise<never>((_, reject) => {
    expire = () => {
      abort.abort(new Error(`The exporter made no progress for ${timeoutMs / 1000} seconds.`));
      reject(abort.signal.reason);
    };
  });
  const progress = () => {
    clearTimeout(timer);
    if (!abort.signal.aborted) timer = setTimeout(expire, timeoutMs);
  };
  async function* rows() {
    for await (const source of table === "agent_usage" ? usage : infra) {
      abort.signal.throwIfAborted();
      progress();
      const row: Record<string, unknown> =
        "costMicros" in source
          ? { ...source, exportedAt, cost: decimalCost(source.costMicros) }
          : { ...source, exportedAt, day: Date.parse(source.day), workspaceId };
      count++;
      yield columns.map(({ property, type }): CostValue => {
        const value = row[property] as CostValue;
        return type === "int64" && typeof value === "number" ? BigInt(value) : value;
      });
    }
    read = true;
  }
  progress();
  try {
    await Promise.race([
      costs.export({
        table,
        workspaceId,
        day,
        columns: columns.map(({ name, type }) => ({ name, type })),
        rows: rows(),
        signal: abort.signal,
        send: async (file) => {
          abort.signal.throwIfAborted();
          if (!read) throw new Error("The exporter sent a file before it had read every row.");
          // Why: The limit is for the exporter. An upload that was given up here could still finish later and replace a newer file.
          clearTimeout(timer);
          await upload(file);
          sent = true;
          progress();
        },
      }),
      expired,
    ]);
    if (!sent) throw new Error("The exporter sent no file.");
    return count;
  } finally {
    clearTimeout(timer);
  }
}
