import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BasicType } from "hyparquet-writer";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  pluginSettings,
  type CostColumn,
  type CostExportBatch,
  type Exporter,
} from "../../../src/plugins/api";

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

const values = z.strictObject({
  enabled: z.boolean().default(false).meta({
    title: "Daily export",
    description:
      "Runs at 01:00 UTC. The files go to paws/costs/ in the S3 storage that is set under Workspace › Storage.",
  }),
  days: z.int().min(1).max(92).default(1).meta({
    title: "Days for Run now",
    description: "How many days Run now exports. The last one is yesterday in UTC.",
  }),
});

export const parquetExporter: Exporter = {
  definition: {
    kind: "exporter",
    name: "parquet",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: "0.1.0",
    needs: [],
    settings: pluginSettings({
      schemaVersion: 1,
      scope: "workspace",
      values,
      actions: [
        { id: "check", label: "Check connection", kind: "check" },
        { id: "run", label: "Run now", kind: "run" },
      ],
    }),
  },
  costs: { extension: "parquet", export: writeParquet },
};
