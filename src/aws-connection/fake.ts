import type { AwsApi, AwsSessionCredentials } from "./api";
import type { CloudWatchApi } from "./tools";

export type FakeAwsCall = {
  operation:
    | "sts:AssumeRole"
    | "sts:GetCallerIdentity"
    | "cloudwatch:GetMetricData"
    | "logs:StartQuery"
    | "logs:GetQueryResults"
    | "logs:StopQuery";
  region: string;
  accessKeyId: string | null;
};

function failure(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

/** STS for one customer role. Credentials it issues are recorded so tests can find leaks. */
export function fakeAwsApi(account: {
  accountId: string;
  roleArn: string;
  externalId: string;
  now?: () => number;
}) {
  const now = account.now ?? Date.now;
  const calls: FakeAwsCall[] = [];
  const issued: AwsSessionCredentials[] = [];
  const names = new Map<string, string>();
  const state = {
    answerAs: null as string | null,
    sessionSeconds: 900,
    runningPolls: 0,
    onPoll: (_poll: number) => {},
    rows: [] as { field: string; value: string }[][],
    points: { timestamps: [] as number[], values: [] as number[] },
    queries: [] as { queryId: string; logGroup: string; query: string }[],
  };

  /** Throws as AWS does for an unknown or expired session; a test's work calls this. */
  function check(credentials: AwsSessionCredentials) {
    if (!names.has(credentials.accessKeyId)) throw failure("InvalidClientTokenId");
    if (credentials.expiresAt <= now()) throw failure("ExpiredTokenException");
  }

  const api: AwsApi = {
    async assumeRole(input) {
      calls.push({ operation: "sts:AssumeRole", region: input.region, accessKeyId: null });
      if (input.signal?.aborted) throw failure("AbortError");
      if (input.roleArn !== account.roleArn || input.externalId !== account.externalId)
        throw failure("AccessDenied");
      const n = issued.length + 1;
      const credentials = {
        accessKeyId: `ASIAFAKE${n}`,
        secretAccessKey: `AWS-SECRET-SENTINEL-${n}`,
        sessionToken: `AWS-SESSION-SENTINEL-${n}`,
        expiresAt: now() + Math.min(input.durationSeconds, state.sessionSeconds) * 1000,
      };
      issued.push(credentials);
      names.set(credentials.accessKeyId, input.sessionName);
      return credentials;
    },

    async callerIdentity(input) {
      const { credentials } = input;
      calls.push({
        operation: "sts:GetCallerIdentity",
        region: input.region,
        accessKeyId: credentials.accessKeyId,
      });
      check(credentials);
      const answered = state.answerAs ?? account.accountId;
      const role = account.roleArn.split("/").at(-1);
      const name = names.get(credentials.accessKeyId);
      return { account: answered, arn: `arn:aws:sts::${answered}:assumed-role/${role}/${name}` };
    },
  };

  const record = (
    operation: FakeAwsCall["operation"],
    session: { region: string; credentials: AwsSessionCredentials },
  ) => {
    calls.push({ operation, region: session.region, accessKeyId: session.credentials.accessKeyId });
  };
  let polls = 0;
  const cloudwatch: CloudWatchApi = {
    async getMetricData(input) {
      record("cloudwatch:GetMetricData", input.session);
      check(input.session.credentials);
      return state.points;
    },
    async startQuery(input) {
      record("logs:StartQuery", input.session);
      check(input.session.credentials);
      const queryId = `query-${state.queries.length + 1}`;
      state.queries.push({ queryId, logGroup: input.logGroup, query: input.query });
      return queryId;
    },
    async getQueryResults(input) {
      record("logs:GetQueryResults", input.session);
      state.onPoll(++polls);
      check(input.session.credentials);
      if (polls <= state.runningPolls) return { status: "Running", rows: [] };
      return { status: "Complete", rows: state.rows };
    },
    async stopQuery(input) {
      record("logs:StopQuery", input.session);
      check(input.session.credentials);
    },
  };

  return { api, cloudwatch, calls, issued, state, check };
}
