import { expect, test } from "bun:test";
import {
  AWS_ROLE_TEMPLATE,
  AwsAccessError,
  AwsConnectionError,
  checkConfig,
  fakeAwsApi,
  newExternalId,
  openAwsSessions,
  type AwsSession,
} from "../src/aws-connection";

const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/PawsCloudWatchRead`;
const REGION = "eu-west-1";
const LOG_GROUP = "/aws/lambda/checkout";
const KEY = { workspaceId: "w1", connectionId: "c1", revision: 1 };

function world() {
  const clock = { at: Date.UTC(2026, 11, 13, 1, 0) };
  const now = () => clock.at;
  const config = checkConfig({
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: REGION,
    externalId: newExternalId(),
    logGroups: [LOG_GROUP],
    namespaces: ["AWS/ApplicationELB"],
  });
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId: config.externalId, now });
  const sessions = openAwsSessions({ api: aws.api, now });
  const assumed = () => aws.calls.filter((call) => call.operation === "sts:AssumeRole").length;
  const seen: AwsSession[] = [];
  const read = async (session: AwsSession) => {
    aws.check(session.credentials);
    seen.push(session);
    return "data";
  };
  return { clock, config, aws, sessions, assumed, seen, read };
}

test("a mismatched account, role, external ID or region fails before any work runs", async () => {
  const base = {
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: REGION,
    externalId: newExternalId(),
    logGroups: [LOG_GROUP],
    namespaces: [],
  };
  for (const bad of [
    { accountId: "999988887777" },
    { roleArn: "arn:aws:iam::222233334444:user/someone" },
    { region: "cn-north-1" },
    { region: "mars" },
    { externalId: "chosen-by-customer" },
    { logGroups: ["*"] },
    { logGroups: [], namespaces: [] },
  ])
    expect(() => checkConfig({ ...base, ...bad })).toThrow(AwsConnectionError);

  const w = world();
  let ran = 0;
  const work = async () => ++ran;
  await expect(
    w.sessions.use(KEY, { ...w.config, externalId: newExternalId() }, work),
  ).rejects.toThrow("could not assume the role");
  w.aws.state.answerAs = "999988887777";
  await expect(w.sessions.use(KEY, w.config, work)).rejects.toThrow("another account or role");
  w.aws.state.answerAs = null;
  const other = { ...w.config, roleArn: `arn:aws:iam::${ACCOUNT}:role/Other` };
  await expect(w.sessions.use(KEY, other, work)).rejects.toThrow(AwsAccessError);
  expect(ran).toBe(0);

  expect(await w.sessions.use(KEY, w.config, w.read)).toBe("data");
  expect(w.seen[0]!.region).toBe(REGION);
  expect(w.aws.calls.every((call) => call.region === REGION)).toBe(true);
});

test("sessions are cached per connection and renew once when AWS reports them expired", async () => {
  const w = world();
  await w.sessions.use(KEY, w.config, w.read);
  await w.sessions.use(KEY, w.config, w.read);
  expect(w.assumed()).toBe(1);
  await w.sessions.use({ ...KEY, connectionId: "c2" }, w.config, w.read);
  await w.sessions.use({ ...KEY, revision: 2 }, w.config, w.read);
  expect(w.assumed()).toBe(3);
  expect(new Set(w.seen.map((s) => s.credentials.accessKeyId)).size).toBe(3);

  w.clock.at += 14 * 60_000 + 1;
  await w.sessions.use(KEY, w.config, w.read);
  expect(w.assumed()).toBe(4);

  let calls = 0;
  const expiresOnce = async (session: AwsSession) => {
    if (calls++ === 0) w.clock.at += 15 * 60_000;
    return w.read(session);
  };
  expect(await w.sessions.use(KEY, w.config, expiresOnce)).toBe("data");
  expect(w.assumed()).toBe(5);

  const alwaysExpired = async () => {
    const error = new Error("expired");
    error.name = "ExpiredTokenException";
    throw error;
  };
  await expect(w.sessions.use(KEY, w.config, alwaysExpired)).rejects.toThrow(
    "expired again after renewal",
  );
  expect(w.assumed()).toBe(6);

  w.sessions.forget(KEY.connectionId);
  await w.sessions.use(KEY, w.config, w.read);
  expect(w.assumed()).toBe(7);
});

test("one caller's abort fails only that caller and the credentials stay out of errors", async () => {
  const w = world();
  const aborted = new AbortController();
  aborted.abort();
  const [cancelled, other] = await Promise.allSettled([
    w.sessions.use(KEY, w.config, w.read, aborted.signal),
    w.sessions.use(KEY, w.config, w.read),
  ]);
  expect(cancelled.status).toBe("rejected");
  expect(other).toEqual({ status: "fulfilled", value: "data" });

  w.aws.state.answerAs = "999988887777";
  const failed = await w.sessions
    .use({ ...KEY, connectionId: "c9" }, w.config, w.read)
    .catch((error: unknown) => error as Error);
  const text = `${String(failed)} ${JSON.stringify(failed)}`;
  for (const credentials of w.aws.issued)
    for (const secret of [credentials.secretAccessKey, credentials.sessionToken])
      expect(text).not.toContain(secret);
});

type Statement = {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
  Principal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function resolve(value: unknown, params: Record<string, string | string[]>): unknown {
  if (Array.isArray(value)) return value.map((entry) => resolve(entry, params));
  if (typeof value !== "object" || value === null) return value;
  const node = value as Record<string, unknown>;
  if ("Ref" in node) return params[node.Ref as string];
  if ("Fn::Join" in node) {
    const [delimiter, parts] = node["Fn::Join"] as [string, unknown];
    return (resolve(parts, params) as unknown[]).flat().join(delimiter);
  }
  if ("Fn::Split" in node) {
    const [delimiter, text] = node["Fn::Split"] as [string, unknown];
    return (resolve(text, params) as string).split(delimiter);
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, entry]) => [key, resolve(entry, params)]),
  );
}

test("the role template trusts only the Paws principal with the external ID and grants the minimum reads", () => {
  const template = AWS_ROLE_TEMPLATE as {
    Parameters: Record<string, { AllowedPattern?: string }>;
    Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
  };
  expect(Object.values(template.Resources).map((resource) => resource.Type)).toEqual([
    "AWS::IAM::Role",
  ]);
  const role = template.Resources.PawsRole!.Properties;
  expect(role.ManagedPolicyArns).toBeUndefined();
  expect(role.PermissionsBoundary).toBeUndefined();
  expect(role.MaxSessionDuration).toBe(3600);

  const params = {
    TrustedPrincipalArn: "arn:aws:iam::111111111111:role/paws-host",
    ExternalId: "paws-0123456789abcdef0123456789abcdef",
    LogGroupNames: [LOG_GROUP, "/aws/lambda/payments"],
    RoleName: "PawsCloudWatchRead",
    "AWS::Region": REGION,
  };
  for (const [name, value] of Object.entries(params)) {
    const pattern = template.Parameters[name]?.AllowedPattern;
    if (pattern) expect(new RegExp(pattern).test(value as string)).toBe(true);
  }
  const trust = resolve(role.AssumeRolePolicyDocument, params) as { Statement: Statement[] };
  expect(trust.Statement).toEqual([
    {
      Effect: "Allow",
      Principal: { AWS: params.TrustedPrincipalArn },
      Action: "sts:AssumeRole",
      Condition: { StringEquals: { "sts:ExternalId": params.ExternalId } },
    },
  ]);

  const [policy] = resolve(role.Policies, params) as {
    PolicyDocument: { Statement: Statement[] };
  }[];
  const statements = policy!.PolicyDocument.Statement;
  expect(statements.every((statement) => statement.Effect === "Allow")).toBe(true);
  expect(statements.flatMap((statement) => [statement.Action].flat()).toSorted()).toEqual([
    "cloudwatch:GetMetricData",
    "logs:GetQueryResults",
    "logs:StartQuery",
    "logs:StopQuery",
  ]);
  for (const statement of statements)
    expect(statement.Condition).toEqual({ StringEquals: { "aws:RequestedRegion": REGION } });
  const start = statements.find((statement) => statement.Action === "logs:StartQuery")!;
  expect(start.Resource).toEqual([
    `arn:aws:logs:*:*:log-group:${LOG_GROUP}`,
    "arn:aws:logs:*:*:log-group:/aws/lambda/payments",
    `arn:aws:logs:*:*:log-group:${LOG_GROUP}:*`,
    "arn:aws:logs:*:*:log-group:/aws/lambda/payments:*",
  ]);
  expect(JSON.stringify(template)).not.toMatch(
    /ReadOnlyAccess|"\*:\*"|"logs:\*"|"cloudwatch:\*"|FilterLogEvents|GetLogEvents/,
  );
});
