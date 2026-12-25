import {
  costExportColumns,
  costExportInfraPageSteps,
  costExportUsagePageSteps,
  type CostExportInfraRow,
  type CostExportUsageRow,
  type Db,
} from "../db";
import { journal } from "../journal";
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
  async function* rows() {
    for await (const source of table === "agent_usage" ? usage : infra) {
      if (abort.signal.aborted) return;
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
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      journal(
        `Exporter "${exporter.definition.name}" did not finish ${table} for ${day} within ${timeoutMs / 1000} seconds.`,
      );
      reject(new Error(`Cost export timed out after ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
  });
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
          if (abort.signal.aborted) throw new Error("Cost export timed out.");
          await upload(file);
        },
      }),
      timeout,
    ]);
    return count;
  } finally {
    clearTimeout(timer);
  }
}
