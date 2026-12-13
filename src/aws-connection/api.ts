import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

export type AwsSessionCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number;
};

export type AwsApi = {
  assumeRole(input: {
    region: string;
    roleArn: string;
    externalId: string;
    sessionName: string;
    durationSeconds: number;
    signal?: AbortSignal;
  }): Promise<AwsSessionCredentials>;
  callerIdentity(input: {
    region: string;
    credentials: AwsSessionCredentials;
    signal?: AbortSignal;
  }): Promise<{ account: string; arn: string }>;
};

const options = (signal: AbortSignal | undefined) =>
  signal === undefined ? {} : { abortSignal: signal };

/** STS through the AWS SDK. The workload's own identity comes from the SDK's default chain. */
export function sdkAwsApi(): AwsApi {
  return {
    async assumeRole(input) {
      const out = await new STSClient({ region: input.region }).send(
        new AssumeRoleCommand({
          RoleArn: input.roleArn,
          ExternalId: input.externalId,
          RoleSessionName: input.sessionName,
          DurationSeconds: input.durationSeconds,
        }),
        options(input.signal),
      );
      const found = out.Credentials;
      if (!found?.AccessKeyId || !found.SecretAccessKey || !found.SessionToken || !found.Expiration)
        throw new Error("AssumeRole returned no credentials.");
      return {
        accessKeyId: found.AccessKeyId,
        secretAccessKey: found.SecretAccessKey,
        sessionToken: found.SessionToken,
        expiresAt: found.Expiration.getTime(),
      };
    },

    async callerIdentity(input) {
      const { credentials } = input;
      const client = new STSClient({
        region: input.region,
        credentials: { ...credentials, expiration: new Date(credentials.expiresAt) },
      });
      const out = await client.send(new GetCallerIdentityCommand({}), options(input.signal));
      return { account: out.Account ?? "", arn: out.Arn ?? "" };
    },
  };
}
