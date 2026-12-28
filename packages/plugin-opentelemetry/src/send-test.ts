import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type {
  MonitoringResult,
  MonitoringSettings,
  PluginActionResult,
} from "../../../src/plugins/api";
import { load, message, tracked } from "./connection";
import { OTLP_EXPORTERS, type ExporterLoaders } from "./exporters";

const TIMEOUT_MS = 10_000;
const HOUR_MS = 3_600_000;
// Why: HTTP 401 and 403, and the gRPC codes for no permission and no sign-in.
const REFUSED = [401, 403, 7, 16];

async function exportOne(
  { endpoint, environment, connection }: MonitoringSettings,
  header: string | undefined,
  loaders: ExporterLoaders,
): Promise<MonitoringResult> {
  let result: MonitoringResult | undefined;
  try {
    const set = await load(connection.protocol, loaders);
    const exporter = set.metrics({
      url: endpoint,
      headers: header ? { [connection.headerName]: header } : {},
      timeoutMillis: TIMEOUT_MS,
      temporality: connection.temporality,
    });
    const reader = new PeriodicExportingMetricReader({
      exporter: tracked(
        exporter,
        (outcome) => (result = outcome),
        () => false,
      ),
      exportIntervalMillis: HOUR_MS,
      exportTimeoutMillis: TIMEOUT_MS,
    });
    const resource = resourceFromAttributes({
      "service.name": "paws",
      ...(environment === "" ? {} : { "deployment.environment": environment }),
    });
    const provider = new MeterProvider({ resource, readers: [reader] });
    provider.getMeter("paws").createCounter("paws.telemetry.check").add(1);
    await provider.shutdown();
  } catch (error) {
    result ??= { ok: false, error: message(error), status: null };
  }
  return result ?? { ok: false, error: "No metric was exported.", status: null };
}

export async function sendTest(
  values: MonitoringSettings,
  header: string | undefined,
  loaders: ExporterLoaders = OTLP_EXPORTERS,
): Promise<PluginActionResult> {
  const answer = (state: "working" | "limited" | "rejected" | "unreachable", text: string) =>
    ({ kind: "status", state, facts: [{ name: "Test", text }] }) as const;
  if (!values.endpoint) return answer("unreachable", "Enter an address first.");
  const result = await exportOne(values, header, loaders);
  if (result.ok) return answer("working", "The test metric arrived. Nothing was saved.");
  const { error, status, body = "" } = result;
  const said = body.replace(/\s+/g, " ").trim().slice(0, 300);
  const text = `${error}${status === null ? "" : ` (${status})`}${said === "" ? "" : `: ${said}`}`;
  if (status === null) return answer("unreachable", text);
  return answer(REFUSED.includes(status) ? "rejected" : "limited", text);
}
