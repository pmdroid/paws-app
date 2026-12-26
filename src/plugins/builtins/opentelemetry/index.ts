import { PLUGIN_API_VERSION, type Exporter } from "../../api";
import type { ExporterLoaders } from "./exporters";
import type { MinuteTotals } from "./minutes";

export type { ExporterConfig, ExporterLoaders, ExporterSet } from "./exporters";

export function createOpenTelemetryExporter(
  loaders?: ExporterLoaders,
): Exporter & Required<Pick<Exporter, "monitoring">> {
  // Invariant: Running totals outlive a connection, so saving the settings doesn't reset cumulative counters.
  const totals: MinuteTotals = new Map();
  return {
    definition: {
      kind: "exporter",
      name: "opentelemetry",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
      configSchema: false,
    },
    monitoring: {
      // Why: The runner imports the plugins module too and never exports, so it shouldn't load the libraries.
      open: async (options) =>
        (await import("./connection")).openConnection(options, totals, loaders),
      check: async (options) => (await import("./connection")).checkConnection(options, loaders),
    },
  };
}
