import {
  PLUGIN_API_VERSION,
  type Exporter,
  type MonitoringSettings,
} from "../../../src/plugins/api";
import type { ExporterLoaders } from "./exporters";
import type { MinuteTotals } from "./minutes";
import { settings } from "./settings";

export type { ExporterConfig, ExporterLoaders, ExporterSet } from "./exporters";

export function createOpenTelemetryExporter(loaders?: ExporterLoaders): Exporter {
  // Invariant: Running totals outlive a connection, so saving the settings doesn't reset cumulative counters.
  const totals: MinuteTotals = new Map();
  return {
    definition: {
      kind: "exporter",
      name: "opentelemetry",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.2.0",
      needs: [],
      settings,
    },
    monitoring: {
      // Why: The runner imports the plugins module too and never exports, so it shouldn't load the libraries.
      open: async (options) =>
        (await import("./connection")).openConnection(options, totals, loaders),
    },
    runAction: async (_id, { values, secrets }) =>
      (await import("./send-test")).sendTest(
        { ...settings.defaults, ...values } as MonitoringSettings,
        secrets.get("header"),
        loaders,
      ),
  };
}
