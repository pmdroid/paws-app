import type { AwsApi, AwsSessionCredentials } from "./api";
import { sigV4Authorization, type CallerIdentityProof } from "./proof";

export type FakeAwsCall = {
  operation: "sts:AssumeRole" | "sts:GetCallerIdentity" | "sts:GetCallerIdentity (forwarded)";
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
  const state = { answerAs: null as string | null, sessionSeconds: 900 };

  /** Throws as AWS does for an unknown or expired session; a test's work calls this. */
  function check(credentials: AwsSessionCredentials) {
    if (!names.has(credentials.accessKeyId)) throw failure("InvalidClientTokenId");
    if (credentials.expiresAt <= now()) throw failure("ExpiredTokenException");
  }

  function arnOf(credentials: AwsSessionCredentials) {
    const answered = state.answerAs ?? account.accountId;
    const role = account.roleArn.split("/").at(-1);
    const name = names.get(credentials.accessKeyId);
    return { account: answered, arn: `arn:aws:sts::${answered}:assumed-role/${role}/${name}` };
  }

  function identify(proof: CallerIdentityProof) {
    const one = (name: string) => proof.headers[name]?.[0] ?? "";
    const authorization = one("Authorization");
    const accessKeyId = /Credential=([^/]+)\//.exec(authorization)?.[1] ?? "";
    const region = /^https:\/\/sts\.([a-z0-9-]+)\.amazonaws\.com$/.exec(proof.url)?.[1] ?? "";
    calls.push({ operation: "sts:GetCallerIdentity (forwarded)", region, accessKeyId });
    const credentials = issued.find((entry) => entry.accessKeyId === accessKeyId);
    if (credentials === undefined) throw failure("InvalidClientTokenId");
    const signed = Object.fromEntries(
      Object.entries(proof.headers)
        .filter(([name]) => name !== "Authorization" && name !== "User-Agent")
        .map(([name, values]) => [name, values.join(",")]),
    );
    const expected = sigV4Authorization({
      method: proof.method,
      path: "/",
      headers: signed,
      body: proof.body,
      region,
      service: "sts",
      credentials,
      amzDate: one("X-Amz-Date"),
    });
    if (expected !== authorization || one("X-Amz-Security-Token") !== credentials.sessionToken)
      throw failure("SignatureDoesNotMatch");
    check(credentials);
    return arnOf(credentials);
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
      return arnOf(credentials);
    },
  };

  return { api, calls, issued, state, check, identify };
}
