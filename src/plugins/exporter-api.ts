import type { PluginDefinition } from "./api";

export type CostTable = "agent_usage" | "infra_cost";
export type CostColumn = Readonly<{
  name: string;
  type: "boolean" | "int64" | "string" | "date" | "timestamp";
}>;
/* Invariant: int64 values are bigint, date and timestamp values are epoch milliseconds. */
export type CostValue = null | boolean | number | bigint | string;

/* Why: Core reads the rows, keeps the schedule, the run history and the storage key, and uploads what `send` gets. The exporter only turns rows into its file format. */
export type CostExportBatch = Readonly<{
  table: CostTable;
  workspaceId: string;
  day: string;
  columns: readonly CostColumn[];
  rows: AsyncIterable<readonly CostValue[]>;
  signal: AbortSignal;
  send(file: Blob): Promise<void>;
}>;

export type Exporter = Readonly<{
  definition: PluginDefinition & Readonly<{ kind: "exporter" }>;
  costs?: Readonly<{ extension: string; export(batch: CostExportBatch): Promise<void> }>;
}>;
