import { expect, test } from "bun:test";
import {
  AwsQueryError,
  awsToolSource,
  checkConfig,
  fakeAwsApi,
  newExternalId,
  openAwsCloudWatchTools,
  openAwsSessions,
  type AwsToolBinding,
} from "../src/aws-connection";
import type { ToolContext } from "../src/tool-grants";
import { waitFor } from "./wait-for";

const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/PawsCloudWatchRead`;
const LOG_GROUP = "/aws/lambda/checkout";
const NAMESPACE = "AWS/ApplicationELB";

function world() {
  const clock = { at: Date.UTC(2026, 11, 13, 1, 0) };
  const now = () => clock.at;
  const config = checkConfig({
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: "eu-west-1",
    externalId: newExternalId(),
    logGroups: [LOG_GROUP],
    namespaces: [NAMESPACE],
  });
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId: config.externalId, now });
  const sessions = openAwsSessions({ api: aws.api, now });
  const timer = new AbortController();
  const tools = openAwsCloudWatchTools({
    sessions,
    api: aws.cloudwatch,
    now,
    pollMs: 0,
    deadline: () => timer.signal,
  });
  const binding: AwsToolBinding = {
    key: { workspaceId: "w1", connectionId: "c1", revision: 1 },
    endpoint: "https://logs.eu-west-1.amazonaws.com",
    config,
  };
  const ops = (prefix: string) =>
    aws.calls.filter((call) => call.operation.startsWith(prefix)).map((call) => call.accessKeyId);
  return { clock, aws, tools, binding, timer, ops };
}

const metric = { namespace: NAMESPACE, metric: "TargetResponseTime", stat: "p99", period: 300 };
const MAX_MINUTES_PLUS_ONE = 7 * 24 * 60 + 1;
const counts = { logGroup: LOG_GROUP, filter: "timeout", binMinutes: 5, minutes: 60 };

test("requests outside the configured groups, namespaces and caps are refused before any AWS call", async () => {
  const w = world();
  const signal = new AbortController().signal;
  for (const bad of [
    { ...metric, namespace: "AWS/EC2", minutes: 60 },
    { ...metric, minutes: MAX_MINUTES_PLUS_ONE },
    { ...metric, period: 60, minutes: 101 },
    { ...metric, stat: "IQM", minutes: 60 },
    { ...metric, dimensions: [{ name: "LB", value: 'x" | fields @message' }], minutes: 60 },
  ])
    await expect(w.tools.metricAggregate(w.binding, bad, signal)).rejects.toThrow(AwsQueryError);
  for (const bad of [
    { ...counts, logGroup: "/aws/lambda/payments" },
    { ...counts, logGroup: "*" },
    { ...counts, filter: '" | fields @message' },
    { ...counts, minutes: 24 * 60 + 1 },
    { ...counts, binMinutes: 1, minutes: 100 },
  ])
    await expect(w.tools.logCounts(w.binding, bad, signal)).rejects.toThrow(AwsQueryError);
  expect(w.aws.calls).toEqual([]);
});

test("a metric aggregate and a log count read only the pinned resource and return aggregates", async () => {
  const w = world();
  const signal = new AbortController().signal;
  const at = w.clock.at;
  Object.assign(w.aws.state.points, {
    timestamps: [at - 60_000, at - 120_000],
    values: [0.4, 0.2],
  });
  const read = () => w.tools.metricAggregate(w.binding, { ...metric, minutes: 60 }, signal);
  const first = await read();
  expect(first.points.map((point) => point.value)).toEqual([0.2, 0.4]);
  expect(first.truncated).toBe(false);
  w.aws.state.points.status = "PartialData";
  expect((await read()).truncated).toBe(true);
  w.aws.state.points.status = "Forbidden";
  await expect(read()).rejects.toThrow("Forbidden");
  const stamps = Array.from({ length: 100 }, (_, i) => at - i * 300_000);
  Object.assign(w.aws.state.points, { status: "Complete", timestamps: stamps });
  w.aws.state.points.values = stamps.map((_, i) => -123456.789012345 - i);
  const full = await w.tools.metricAggregate(w.binding, { ...metric, minutes: 500 }, signal);
  expect(full.points).toHaveLength(100);
  expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThan(8192);

  w.aws.state.runningPolls = 1;
  const bin = "2026-12-13 00:55:00.000";
  w.aws.state.rows = [
    [
      { field: "bin(5m)", value: bin },
      { field: "count", value: "7" },
    ],
  ];
  const found = await w.tools.logCounts(w.binding, counts, signal);
  expect(found.bins).toEqual([{ bin, count: 7 }]);
  expect(w.aws.state.queries).toEqual([
    {
      queryId: "query-1",
      logGroup: LOG_GROUP,
      query:
        'fields @timestamp | filter @message like "timeout" | stats count(*) as count by bin(5m)',
    },
  ]);
  expect(w.ops("logs:StopQuery")).toEqual([]);
});

test("a session that expires while a query runs renews without starting the query again", async () => {
  const w = world();
  w.aws.state.runningPolls = 1;
  w.aws.state.onPoll = (poll) => {
    if (poll === 1) w.clock.at += 16 * 60_000;
  };
  await w.tools.logCounts(w.binding, counts, new AbortController().signal);
  expect(w.ops("logs:StartQuery")).toEqual(["ASIAFAKE1"]);
  expect(w.ops("logs:GetQueryResults")).toEqual(["ASIAFAKE1", "ASIAFAKE2"]);
  expect(w.ops("logs:StopQuery")).toEqual([]);
});

test("a query aborted after StartQuery calls StopQuery with renewed credentials", async () => {
  const w = world();
  const caller = new AbortController();
  w.aws.state.runningPolls = 100;
  w.aws.state.onPoll = () => {
    w.clock.at += 16 * 60_000;
    caller.abort();
  };
  await expect(w.tools.logCounts(w.binding, counts, caller.signal)).rejects.toThrow();
  expect(w.ops("logs:StartQuery")).toEqual(["ASIAFAKE1"]);
  expect(w.ops("logs:StopQuery")).toEqual(["ASIAFAKE2"]);
});

test("a caller who aborts during StartQuery gets it stopped, and one gone before never starts it", async () => {
  const w = world();
  const caller = new AbortController();
  w.aws.state.onStart = () => caller.abort();
  await expect(w.tools.logCounts(w.binding, counts, caller.signal)).rejects.toThrow("cancelled");
  await waitFor(() => w.ops("logs:StopQuery").length === 1, { what: "StopQuery" });
  // The first session is still valid, yet StopQuery runs on a newly assumed one.
  expect(w.ops("logs:StopQuery")).toEqual(["ASIAFAKE2"]);
  expect(w.ops("logs:GetQueryResults")).toEqual([]);
  // A caller already gone when the session arrives never starts a query.
  await expect(w.tools.logCounts(w.binding, counts, caller.signal)).rejects.toThrow("cancelled");
  w.aws.state.runningPolls = 1;
  await w.tools.logCounts(w.binding, counts, new AbortController().signal);
  expect(w.aws.state.queries.map((query) => query.queryId)).toEqual(["query-1", "query-2"]);
});

test("a query past its deadline calls StopQuery with renewed credentials", async () => {
  const w = world();
  w.aws.state.runningPolls = 100;
  w.aws.state.onPoll = (poll) => {
    if (poll === 2) {
      w.clock.at += 16 * 60_000;
      w.timer.abort();
    }
  };
  await expect(
    w.tools.logCounts(w.binding, counts, new AbortController().signal),
  ).rejects.toThrow();
  expect(w.ops("logs:GetQueryResults")).toEqual(["ASIAFAKE1", "ASIAFAKE1"]);
  expect(w.ops("logs:StopQuery")).toEqual(["ASIAFAKE2"]);
});

const channel = (workspaceId: string): ToolContext => ({
  workspaceId,
  actor: { kind: "slack_channel", teamId: "T1", slackUserId: "U1" },
  destination: {
    kind: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    external: false,
    generation: 1,
    revision: 1,
  },
  modelProvider: "anthropic",
  requestId: "r1",
});

test("the tools are offered only to Slack channel chat while the slackAgent experiment is on", async () => {
  const w = world();
  const gate = { on: false };
  const source = awsToolSource({
    enabled: async () => gate.on,
    bindings: async (workspaceId) => (workspaceId === "w1" ? [w.binding] : []),
    tools: w.tools,
  });
  expect(await source.tools(channel("w1"))).toEqual([]);
  gate.on = true;
  const offered = await source.tools(channel("w1"));
  expect(offered.map((tool) => tool.operation)).toEqual([
    "aws.get_metric_statistics",
    "aws.search_log_counts",
  ]);
  expect(await source.tools({ ...channel("w1"), destination: { kind: "planning" } })).toEqual([]);
  expect(await source.tools({ ...channel("w1"), destination: { kind: "slack_dm" } })).toEqual([]);
  expect(await source.tools(channel("w2"))).toEqual([]);
  expect(offered.map((tool) => tool.resource({ ...metric, ...counts }))).toEqual([
    NAMESPACE,
    `log-group:${LOG_GROUP}`,
  ]);

  const credential = {
    kind: "secret",
    id: "c9",
    revision: 1,
    origin: "",
    accessToken: "x",
  } as const;
  const { signal } = new AbortController();
  const call = offered[1]!.invoke({ args: counts, resource: "", credential, signal });
  await expect(call).rejects.toThrow("No AWS connection");
  expect(w.aws.calls).toEqual([]);
});
