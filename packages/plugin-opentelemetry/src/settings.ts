import { z } from "zod";
import { pluginSettings, type MonitoringSettings } from "../../../src/plugins/api";

const choice = <const T extends string | number>(titles: readonly (readonly [T, string])[]) =>
  z.union(titles.map(([value, title]) => z.literal(value).meta({ title })));
const onOff = (title: string) => z.boolean().meta({ title });

/* Security: The header goes to this address, so only this computer may be reached without TLS. */
const ADDRESS =
  /^(?:https:\/\/[^\s\\/?#@]+(?:\/[^\s?#]*)?|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:\/[^\s?#]*)?|)$/;

const values = z.strictObject({
  enabled: z
    .boolean()
    .default(false)
    .meta({ title: "Send data", description: "Off by default. It needs an address." }),
  endpoint: z.string().max(2048).regex(ADDRESS).default("").meta({
    title: "Address",
    description:
      "Where your OpenTelemetry collector takes OTLP, such as https://otel.example.com:4318. http works only for this computer. Remove a saved header before you change to another server.",
  }),
  environment: z.string().max(200).default("").meta({
    title: "Environment",
    description: "A name that is sent with everything, such as production.",
  }),
  metrics: z
    .strictObject({
      enabled: onOff("Send metrics"),
      intervalMinutes: choice([
        [1, "1 minute"],
        [5, "5 minutes"],
        [15, "15 minutes"],
      ]).meta({ title: "Send every" }),
      durations: choice([
        ["histogram", "Histogram"],
        ["average", "Average"],
      ]).meta({ title: "Durations as" }),
    })
    .default({ enabled: true, intervalMinutes: 1, durations: "histogram" })
    .meta({ title: "Metrics" }),
  alerts: z
    .strictObject({
      enabled: onOff("Send alerts"),
      minSeverity: choice([
        ["info", "Info"],
        ["warning", "Warning"],
        ["critical", "Critical"],
      ]).meta({ title: "Lowest severity" }),
      sendCleared: onOff("Send cleared alerts"),
    })
    .default({ enabled: true, minSeverity: "warning", sendCleared: true })
    .meta({ title: "Alerts" }),
  items: z
    .strictObject({
      enabled: onOff("Send item updates"),
      scope: choice([
        ["all", "Every state change"],
        ["final", "Final states only"],
        ["failures_and_questions", "Failures and questions"],
      ]).meta({ title: "Which updates" }),
      includeRepositoryAndRunner: onOff("Include repository and runner"),
    })
    .default({ enabled: true, scope: "all", includeRepositoryAndRunner: true })
    .meta({ title: "Item updates" }),
  journal: z
    .strictObject({
      enabled: onOff("Send journal lines"),
      minLevel: choice([
        ["debug", "Debug"],
        ["info", "Info"],
        ["warning", "Warning"],
        ["error", "Error"],
      ]).meta({ title: "Lowest level" }),
    })
    .default({ enabled: false, minLevel: "warning" })
    .meta({ title: "Journal" }),
  traces: z
    .strictObject({
      enabled: onOff("Send traces"),
      which: choice([
        ["all", "All runs"],
        ["failed_or_slow", "Failed or slow runs"],
        ["sample_25", "A 25% sample"],
      ]).meta({ title: "Which runs" }),
      detail: choice([
        ["stages_and_checks", "Stages and checks"],
        ["stages", "Stages only"],
      ]).meta({ title: "Detail" }),
      slowHours: choice([
        [4, "4 hours"],
        [8, "8 hours"],
        [24, "24 hours"],
      ]).meta({ title: "Slow after" }),
    })
    .default({ enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 })
    .meta({ title: "Traces" }),
  // Invariant: A preset fills a whole group, so this one holds only what every preset sets.
  connection: z
    .strictObject({
      protocol: choice([
        ["http/protobuf", "http/protobuf"],
        ["http/json", "http/json"],
        ["grpc", "gRPC"],
      ]).meta({ title: "Protocol" }),
      headerName: z
        .string()
        .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/)
        .meta({ title: "Header name" }),
      temporality: choice([
        ["delta", "Delta"],
        ["cumulative", "Cumulative"],
      ]).meta({ title: "Temporality of metrics" }),
    })
    .default({ protocol: "http/protobuf", headerName: "Authorization", temporality: "delta" })
    .meta({
      title: "Connection details",
      description:
        "A preset sets these. Grafana Cloud takes only cumulative metrics, and Datadog only delta.",
    }),
}) satisfies z.ZodType<MonitoringSettings>;

const secrets = z.strictObject({
  header: z.string().meta({
    title: "Header value",
    description:
      "The API key or license key of your service. For Grafana Cloud, Basic and the instance ID and access policy token in Base64, as its OpenTelemetry card shows it. Leave it out for a collector without sign-in.",
    credentialKind: "opentelemetry-header",
    address: "endpoint",
  }),
});

const DATADOG_SITES = [
  ["us1", "datadoghq.com"],
  ["us3", "us3.datadoghq.com"],
  ["us5", "us5.datadoghq.com"],
  ["eu1", "datadoghq.eu"],
  ["ap1", "ap1.datadoghq.com"],
  ["ap2", "ap2.datadoghq.com"],
  ["uk1", "uk1.datadoghq.com"],
] as const;

type Service = Omit<MonitoringSettings["connection"], "protocol"> & {
  // Invariant: ID, label and address of each region.
  places: readonly (readonly [string, string, string])[];
  help?: string;
};
const SERVICES: readonly Service[] = [
  {
    headerName: "Authorization",
    temporality: "cumulative",
    // Security: Each stack has its own address. It starts empty, so the header doesn't go to the address before it.
    places: [["grafana", "Grafana Cloud", ""]],
    help: "Then paste the OTLP gateway address from the OpenTelemetry card of your stack.",
  },
  {
    headerName: "dd-api-key",
    temporality: "delta",
    places: DATADOG_SITES.map(
      ([id, site]) => [`datadog-${id}`, `Datadog (${site})`, `https://otlp.${site}`] as const,
    ),
  },
  {
    headerName: "x-honeycomb-team",
    temporality: "cumulative",
    places: [
      ["honeycomb-us", "Honeycomb (US)", "https://api.honeycomb.io"],
      ["honeycomb-eu", "Honeycomb (EU)", "https://api.eu1.honeycomb.io"],
    ],
  },
  {
    headerName: "api-key",
    temporality: "delta",
    places: [
      ["newrelic-us", "New Relic (US)", "https://otlp.nr-data.net:4318"],
      ["newrelic-eu", "New Relic (EU)", "https://otlp.eu01.nr-data.net:4318"],
    ],
  },
];

export const settings = pluginSettings({
  schemaVersion: 1,
  scope: "installation",
  values,
  secrets,
  actions: [{ id: "test", label: "Send test", kind: "check" }],
  presets: SERVICES.flatMap(({ places, headerName, temporality, help }) =>
    places.map(([id, label, endpoint]) => ({
      ...{ id, label, ...(help === undefined ? {} : { help }) },
      values: { endpoint, connection: { protocol: "http/protobuf", headerName, temporality } },
    })),
  ),
});
