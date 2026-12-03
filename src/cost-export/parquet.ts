import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fileWriter,
  parquetWriteRows,
  schemaFromColumnData,
  type BasicType,
} from "hyparquet-writer";
import {
  costExportColumns,
  costExportInfraPageSteps,
  costExportUsagePageSteps,
  type CostExportInfraRow,
  type CostExportUsageRow,
  type Db,
} from "../db";

export const DAY_MS = 86_400_000;
export const dayString = (time: number) => new Date(time).toISOString().slice(0, 10);

function decimalCost(micros: bigint | null) {
  if (micros === null) return null;
  const absolute = micros < 0n ? -micros : micros;
  const digits = absolute.toString().padStart(7, "0");
  return `${micros < 0n ? "-" : ""}${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

type Table = keyof typeof costExportColumns;

async function* paginate<Row>(page: (after?: Row) => Promise<Row[]>) {
  let after: Row | undefined;
  for (;;) {
    const rows = await page(after);
    if (!rows.length) return;
    yield* rows;
    after = rows.at(-1);
  }
}

const types = { boolean: "BOOLEAN", number: "INT64", bigint: "INT64", string: "STRING" } as const;

function parquetColumns(table: Table) {
  const columns: { property: string; name: string; type: BasicType | undefined }[] = [];
  for (const [property, column] of Object.entries(costExportColumns[table])) {
    if (column.name.startsWith("cum_")) continue;
    const type = column.name === "day" ? undefined : types[column.dataType as keyof typeof types];
    columns.push({ property, name: column.name, type });
    if (property === "costMicros") columns.push({ property: "cost", name: "cost", type: "STRING" });
  }
  if (table === "infra_cost")
    columns.push({ property: "workspaceId", name: "workspace_id", type: "STRING" });
  return [...columns, { property: "exportedAt", name: "exported_at", type: "TIMESTAMP" as const }];
}

export async function writeCostFile(
  store: Db,
  table: Table,
  workspaceId: string,
  time: number,
  exportedAt: Date,
  upload: (file: Bun.BunFile) => Promise<unknown>,
) {
  const columns = parquetColumns(table);
  const usage = paginate<CostExportUsageRow>((after) =>
    store.run((q) => costExportUsagePageSteps(q, workspaceId, time, time + DAY_MS, after?.id)),
  );
  const infra = paginate<CostExportInfraRow>((after) =>
    store.run((q) => costExportInfraPageSteps(q, workspaceId, dayString(time), after)),
  );
  let count = 0;
  async function* rows() {
    for await (const source of table === "agent_usage" ? usage : infra) {
      const row: Record<string, unknown> =
        "costMicros" in source
          ? { ...source, exportedAt, cost: decimalCost(source.costMicros) }
          : { ...source, exportedAt, day: new Date(source.day), workspaceId };
      count++;
      yield Object.fromEntries(
        columns.map(({ name, property, type }) => {
          const value = row[property];
          return [name, type === "INT64" && typeof value === "number" ? BigInt(value) : value];
        }),
      );
    }
  }

  const dir = await mkdtemp(join(tmpdir(), "paws-cost-export-"));
  try {
    const path = join(dir, "costs.parquet");
    await parquetWriteRows({
      writer: fileWriter(path),
      rows: rows(),
      columns,
      schema: schemaFromColumnData({
        columnData: columns.map((field) => ({ ...field, data: [] })),
        schemaOverrides: {
          day: { name: "day", type: "INT32", converted_type: "DATE", repetition_type: "OPTIONAL" },
        },
      }),
      codec: "SNAPPY",
      rowGroupSize: 8192,
    });
    await upload(Bun.file(path));
    return count;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
