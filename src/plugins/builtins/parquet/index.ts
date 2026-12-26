import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BasicType } from "hyparquet-writer";
import {
  PLUGIN_API_VERSION,
  type CostColumn,
  type CostExportBatch,
  type Exporter,
} from "../../api";

const TYPES: Record<CostColumn["type"], BasicType | undefined> = {
  boolean: "BOOLEAN",
  int64: "INT64",
  string: "STRING",
  timestamp: "TIMESTAMP",
  date: undefined,
};

async function writeParquet({ columns, rows, send }: CostExportBatch) {
  // Why: The runner imports the plugins module too and never exports, so it shouldn't load the library.
  const { fileWriter, parquetWriteRows, schemaFromColumnData } = await import("hyparquet-writer");
  const fields = columns.map(({ name, type }) => ({ name, type: TYPES[type] }));
  const dates = columns.filter(({ type }) => type === "date" || type === "timestamp");
  async function* objects() {
    for await (const row of rows) {
      const object: Record<string, unknown> = {};
      columns.forEach(({ name }, index) => (object[name] = row[index]));
      for (const { name } of dates)
        if (typeof object[name] === "number") object[name] = new Date(object[name]);
      yield object;
    }
  }
  const schemaOverrides = Object.fromEntries(
    columns
      .filter(({ type }) => type === "date")
      .map(({ name }) => [
        name,
        { name, type: "INT32", converted_type: "DATE", repetition_type: "OPTIONAL" } as const,
      ]),
  );
  const dir = await mkdtemp(join(tmpdir(), "paws-cost-export-"));
  try {
    const path = join(dir, "costs.parquet");
    await parquetWriteRows({
      writer: fileWriter(path),
      rows: objects(),
      columns: fields,
      schema: schemaFromColumnData({
        columnData: fields.map((field) => ({ ...field, data: [] })),
        schemaOverrides,
      }),
      codec: "SNAPPY",
      rowGroupSize: 8192,
    });
    await send(Bun.file(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const parquetExporter: Exporter = {
  definition: {
    kind: "exporter",
    name: "parquet",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "1.0.0",
    needs: [],
    configSchema: false,
  },
  costs: { extension: "parquet", export: writeParquet },
};
