import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  StopQueryCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { approvedOrigin } from "../connections";
import { sleep } from "../core";
import { journalCaught } from "../journal";
import type { ToolContext } from "../tool-grants";
import type { RegistryTool, ToolSource } from "../tool-registry";
import { AwsConnectionError, type AwsConnectionConfig } from "./config";
import type { AwsSession, AwsSessionKey, AwsSessions } from "./sessions";

type Call = { session: AwsSession; signal: AbortSignal };
type Window = { start: number; end: number; dimensions: Dimension[] };

export type CloudWatchApi = {
  getMetricData(
    input: Call & Window & Omit<MetricRequest, "minutes"> & { maxDatapoints: number },
  ): Promise<{ status: string; timestamps: number[]; values: number[] }>;
  startQuery(
    input: Call & Omit<Window, "dimensions"> & { logGroup: string; query: string; limit: number },
  ): Promise<string>;
  getQueryResults(
    input: Call & { queryId: string },
  ): Promise<{ status: string; rows: { field: string; value: string }[][] }>;
  stopQuery(input: Call & { queryId: string }): Promise<void>;
};

const sdkConfig = ({ region, credentials }: AwsSession) => ({
  region,
  credentials: { ...credentials, expiration: new Date(credentials.expiresAt) },
});

const logs = (session: AwsSession) => new CloudWatchLogsClient(sdkConfig(session));

export function sdkCloudWatchApi(): CloudWatchApi {
  return {
    async getMetricData(input) {
      const client = new CloudWatchClient(sdkConfig(input.session));
      const Dimensions = input.dimensions.map(({ name, value }) => ({ Name: name, Value: value }));
      const out = await client.send(
        new GetMetricDataCommand({
          MetricDataQueries: [
            {
              Id: "m",
              ReturnData: true,
              MetricStat: {
                Metric: { Namespace: input.namespace, MetricName: input.metric, Dimensions },
                Period: input.period,
                Stat: input.stat,
              },
            },
          ],
          StartTime: new Date(input.start),
          EndTime: new Date(input.end),
          MaxDatapoints: input.maxDatapoints,
          ScanBy: "TimestampDescending",
        }),
        { abortSignal: input.signal },
      );
      const found = out.MetricDataResults?.[0];
      return {
        // A next page means CloudWatch returned only part of the series.
        status: out.NextToken ? "PartialData" : (found?.StatusCode ?? "Complete"),
        timestamps: (found?.Timestamps ?? []).map((at) => at.getTime()),
        values: found?.Values ?? [],
      };
    },

    async startQuery(input) {
      const out = await logs(input.session).send(
        new StartQueryCommand({
          logGroupNames: [input.logGroup],
          queryString: input.query,
          startTime: Math.floor(input.start / 1000),
          endTime: Math.floor(input.end / 1000),
          limit: input.limit,
        }),
        { abortSignal: input.signal },
      );
      if (!out.queryId) throw new Error("StartQuery returned no query ID.");
      return out.queryId;
    },

    async getQueryResults(input) {
      const out = await logs(input.session).send(
        new GetQueryResultsCommand({ queryId: input.queryId }),
        { abortSignal: input.signal },
      );
      const rows = (out.results ?? []).map((row) =>
        row.map((cell) => ({ field: cell.field ?? "", value: cell.value ?? "" })),
      );
      return { status: out.status ?? "Unknown", rows };
    },

    async stopQuery(input) {
      await logs(input.session).send(new StopQueryCommand({ queryId: input.queryId }), {
        abortSignal: input.signal,
      });
    },
  };
}

export const AWS_PROVIDER = "aws";
const MAX_METRIC_MINUTES = 7 * 24 * 60;
const MAX_LOG_MINUTES = 24 * 60;
const MAX_POINTS = 100;
const MAX_ROWS = 100;
const QUERY_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
const POLL_MS = 1_000;
const STATS = ["Average", "Sum", "Minimum", "Maximum", "SampleCount", "p50", "p90", "p99"];
const PERIODS = [60, 300, 900, 3600, 86_400];
const BIN_MINUTES = [1, 5, 15, 60];
const METRIC = /^[A-Za-z0-9._/#:-]{1,255}$/;
const DIMENSION = /^[A-Za-z0-9 ._/#:@=+-]{1,255}$/;
const FILTER = /^[A-Za-z0-9 _.:@=+-]{0,100}$/;
const FAILED = new Set(["Failed", "Cancelled", "Timeout", "Unknown"]);

type Dimension = { name: string; value: string };
type Range = { minutes: number };
export type MetricRequest = Range & { namespace: string; metric: string; stat: string } & {
  dimensions?: Dimension[];
  period: number;
};
export type LogCountRequest = Range & { logGroup: string; filter?: string; binMinutes: number };

export type AwsToolBinding = { key: AwsSessionKey; endpoint: string; config: AwsConnectionConfig };

export class AwsQueryError extends AwsConnectionError {
  override name = "AwsQueryError";
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    if (signal.aborted) reject(signal.reason);
    void work.then(resolve, reject);
  });
}

const whole = (value: unknown, max: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;

function checkMetric(config: AwsConnectionConfig, input: MetricRequest): void {
  if (!config.namespaces.includes(input.namespace))
    throw new AwsQueryError("That namespace isn't approved for this connection.");
  if (!METRIC.test(input.metric)) throw new AwsQueryError("That isn't a metric name.");
  const dimensions = input.dimensions ?? [];
  if (dimensions.length > 5) throw new AwsQueryError("Name at most 5 dimensions.");
  for (const { name, value } of dimensions)
    if (!METRIC.test(name) || !DIMENSION.test(value))
      throw new AwsQueryError("That isn't a dimension name and value.");
  if (!STATS.includes(input.stat)) throw new AwsQueryError("That statistic isn't offered.");
  if (!PERIODS.includes(input.period)) throw new AwsQueryError("That period isn't offered.");
  if (!whole(input.minutes, MAX_METRIC_MINUTES))
    throw new AwsQueryError(`Ask for at most ${MAX_METRIC_MINUTES} minutes.`);
  if (Math.ceil((input.minutes * 60) / input.period) > MAX_POINTS)
    throw new AwsQueryError(`That range has more than ${MAX_POINTS} data points.`);
}

function checkLogs(config: AwsConnectionConfig, input: LogCountRequest): void {
  if (!config.logGroups.includes(input.logGroup))
    throw new AwsQueryError("That log group isn't approved for this connection.");
  if (input.filter !== undefined && !FILTER.test(input.filter))
    throw new AwsQueryError("The filter may use letters, digits, spaces and _ . : @ = + - only.");
  if (!BIN_MINUTES.includes(input.binMinutes)) throw new AwsQueryError("That bin isn't offered.");
  if (!whole(input.minutes, MAX_LOG_MINUTES))
    throw new AwsQueryError(`Ask for at most ${MAX_LOG_MINUTES} minutes.`);
  // A range that doesn't start on a bin boundary touches one more bin at its edges.
  if (Math.ceil(input.minutes / input.binMinutes) + 1 > MAX_ROWS)
    throw new AwsQueryError(`That range has more than ${MAX_ROWS} bins.`);
}

function countQuery(input: LogCountRequest): { query: string; bin: string } {
  const bin = `bin(${input.binMinutes}m)`;
  const filter = input.filter?.trim() ? ` | filter @message like "${input.filter.trim()}"` : "";
  return { query: `fields @timestamp${filter} | stats count(*) as count by ${bin}`, bin };
}

export type AwsCloudWatchTools = ReturnType<typeof openAwsCloudWatchTools>;

export function openAwsCloudWatchTools(options: {
  sessions: AwsSessions;
  api: CloudWatchApi;
  now?: () => number;
  pollMs?: number;
  deadline?: (ms: number) => AbortSignal;
}) {
  const { sessions, api } = options;
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? ((ms: number) => AbortSignal.timeout(ms));

  const run = <T>(b: AwsToolBinding, signal: AbortSignal, work: (s: AwsSession) => Promise<T>) =>
    sessions.use(b.key, b.config, work, signal);

  // StopQuery assumes the role again, so it never runs on the query's possibly stale session.
  async function stop(binding: AwsToolBinding, queryId: string): Promise<void> {
    const signal = AbortSignal.timeout(STOP_TIMEOUT_MS);
    const work = (session: AwsSession) => api.stopQuery({ session, queryId, signal });
    await sessions
      .use(binding.key, binding.config, work, signal, true)
      .catch((error: unknown) => journalCaught(error, "aws-connection.stopQuery", null));
  }

  return {
    async metricAggregate(binding: AwsToolBinding, input: MetricRequest, signal: AbortSignal) {
      checkMetric(binding.config, input);
      const end = now();
      const found = await run(binding, signal, (session) =>
        api.getMetricData({
          ...input,
          session,
          dimensions: input.dimensions ?? [],
          start: end - input.minutes * 60_000,
          end,
          maxDatapoints: MAX_POINTS,
          signal,
        }),
      );
      if (found.status !== "Complete" && found.status !== "PartialData")
        throw new AwsQueryError(`The metric read ended as ${found.status}.`);
      // Minute timestamps and 6 significant digits keep 100 points inside Slack's 8 KiB answer.
      const points = found.timestamps
        .map((at, index) => ({ at, value: found.values[index] }))
        .filter((point) => typeof point.value === "number" && Number.isFinite(point.value))
        .toSorted((a, b) => a.at - b.at)
        .map(({ at, value }) => ({
          timestamp: `${new Date(at).toISOString().slice(0, 16)}Z`,
          value: Number((value as number).toPrecision(6)),
        }));
      const { namespace, metric, stat, period } = input;
      const truncated = points.length > MAX_POINTS || found.status === "PartialData";
      return { truncated, namespace, metric, stat, period, points: points.slice(-MAX_POINTS) };
    },

    async logCounts(binding: AwsToolBinding, input: LogCountRequest, signal: AbortSignal) {
      checkLogs(binding.config, input);
      const watch = AbortSignal.any([signal, deadline(QUERY_TIMEOUT_MS)]);
      const end = now();
      const { query, bin } = countQuery(input);
      const ended = () =>
        signal.aborted
          ? new AwsQueryError("The log query was cancelled.")
          : new AwsQueryError(`The log query took longer than ${QUERY_TIMEOUT_MS / 1000} s.`);
      // StartQuery outlives the caller's wait, so an accepted query yields an ID to stop.
      const own = AbortSignal.timeout(START_TIMEOUT_MS);
      const started = run(binding, own, async (session) => {
        if (watch.aborted) throw ended(); // A caller already gone never starts a query.
        return api.startQuery({
          session,
          logGroup: input.logGroup,
          query,
          start: end - input.minutes * 60_000,
          end,
          limit: MAX_ROWS,
          signal: own,
        });
      });
      const queryId = await untilAborted(started, watch).catch((error: unknown) => {
        if (!watch.aborted) throw error;
        void started.then((id) => stop(binding, id)).catch(() => undefined);
        throw ended();
      });
      let settled = false;
      try {
        for (;;) {
          if (watch.aborted) throw ended();
          const result = await run(binding, watch, (session) =>
            api.getQueryResults({ session, queryId, signal: watch }),
          );
          if (FAILED.has(result.status)) {
            settled = true;
            throw new AwsQueryError(`The log query ended as ${result.status}.`);
          }
          if (result.status === "Complete") {
            settled = true;
            const bins = result.rows.slice(0, MAX_ROWS).map((row) => {
              const cell = (field: string) => row.find((entry) => entry.field === field)?.value;
              return { bin: cell(bin) ?? null, count: Number(cell("count") ?? 0) };
            });
            return {
              logGroup: input.logGroup,
              minutes: input.minutes,
              truncated: result.rows.length > MAX_ROWS,
              bins: bins.toSorted((a, b) => (a.bin ?? "").localeCompare(b.bin ?? "")),
            };
          }
          await sleep(options.pollMs ?? POLL_MS, watch);
        }
      } finally {
        if (!settled) await stop(binding, queryId);
      }
    },
  };
}

const LOG_FIELDS = ["logGroup", "minutes", "bins", "bin", "count", "truncated"];
const METRIC_FIELDS = "namespace metric stat period points timestamp value truncated".split(" ");

/** Slack channel chat binds its tools through PAS-3681, which registers this source. */
export function awsToolSource(options: {
  enabled: () => Promise<boolean>;
  bindings: (workspaceId: string) => Promise<AwsToolBinding[]>;
  tools: AwsCloudWatchTools;
}): ToolSource {
  const { tools } = options;

  async function bound(context: ToolContext, connectionId: string) {
    const found = (await options.bindings(context.workspaceId)).find(
      (entry) =>
        entry.key.connectionId === connectionId && entry.key.workspaceId === context.workspaceId,
    );
    if (found === undefined) throw new AwsQueryError("No AWS connection serves this request.");
    return found;
  }

  function offered(context: ToolContext, origin: string): RegistryTool[] {
    return [
      {
        operation: "aws.get_metric_statistics",
        description:
          "Reads one CloudWatch metric aggregate (a statistic per period) from an approved namespace over the last minutes. No raw data or other namespaces.",
        inputSchema: {
          type: "object",
          properties: {
            namespace: { type: "string", maxLength: 181 },
            metric: { type: "string", pattern: METRIC.source },
            dimensions: {
              type: "array",
              maxItems: 5,
              items: {
                type: "object",
                properties: {
                  name: { type: "string", pattern: METRIC.source },
                  value: { type: "string", pattern: DIMENSION.source },
                },
                required: ["name", "value"],
                additionalProperties: false,
              },
            },
            stat: { enum: STATS },
            period: { enum: PERIODS, description: "Seconds per data point." },
            minutes: { type: "integer", minimum: 1, maximum: MAX_METRIC_MINUTES },
          },
          required: ["namespace", "metric", "stat", "period", "minutes"],
          additionalProperties: false,
        },
        resource: (args) => (typeof args.namespace === "string" ? args.namespace : null),
        origin,
        fields: METRIC_FIELDS,
        async invoke({ args, credential, signal }) {
          const binding = await bound(context, credential.id);
          return tools.metricAggregate(binding, args as MetricRequest, signal);
        },
      },
      {
        operation: "aws.search_log_counts",
        description:
          "Counts events in one approved CloudWatch log group (approved as log-group:<name>; pass the name) per time bin over the last minutes, optionally only those whose message contains a short text. Returns counts only, never log lines.",
        inputSchema: {
          type: "object",
          properties: {
            logGroup: { type: "string", maxLength: 180 },
            filter: { type: "string", pattern: FILTER.source },
            binMinutes: { enum: BIN_MINUTES },
            minutes: { type: "integer", minimum: 1, maximum: MAX_LOG_MINUTES },
          },
          required: ["logGroup", "binMinutes", "minutes"],
          additionalProperties: false,
        },
        // Grant resources start with a letter or digit, and log group names often start with "/".
        resource: (args) =>
          typeof args.logGroup === "string" ? `log-group:${args.logGroup}` : null,
        origin,
        fields: LOG_FIELDS,
        async invoke({ args, credential, signal }) {
          const binding = await bound(context, credential.id);
          return tools.logCounts(binding, args as LogCountRequest, signal);
        },
      },
    ];
  }

  return {
    id: AWS_PROVIDER,
    async tools(context) {
      if (context.destination.kind !== "slack_channel") return [];
      if (!(await options.enabled().catch(() => false))) return [];
      const found = await options.bindings(context.workspaceId);
      const origins = new Set(found.map((entry) => approvedOrigin(entry.endpoint)));
      return [...origins].flatMap((origin) => offered(context, origin));
    },
  };
}
