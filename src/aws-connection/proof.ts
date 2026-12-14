import { createHash, createHmac } from "node:crypto";
import type { AwsSessionCredentials } from "./api";

export type CallerIdentityProof = {
  url: string;
  method: "POST";
  body: string;
  headers: Record<string, string[]>;
};

const BODY = "Action=GetCallerIdentity&Version=2011-06-15";
const FORM = "application/x-www-form-urlencoded; charset=utf-8";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hmac = (key: string | Buffer, text: string) =>
  createHmac("sha256", key).update(text).digest();

export function sigV4Authorization(input: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  credentials: Pick<AwsSessionCredentials, "accessKeyId" | "secretAccessKey">;
  amzDate: string;
}): string {
  const entries = Object.entries(input.headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signed = entries.map(([name]) => name).join(";");
  const canonical = [
    input.method,
    input.path,
    "",
    entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    signed,
    sha256(input.body),
  ].join("\n");
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256(canonical)].join("\n");
  const key = [day, input.region, input.service, "aws4_request"].reduce<string | Buffer>(
    (previous, part) => hmac(previous, part),
    `AWS4${input.credentials.secretAccessKey}`,
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

const amzDate = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");

export function signCallerIdentity(input: {
  region: string;
  credentials: AwsSessionCredentials;
  headers: Record<string, string>;
  now: number;
}): CallerIdentityProof {
  const host = `sts.${input.region}.amazonaws.com`;
  const date = amzDate(input.now);
  const headers: Record<string, string> = {
    ...input.headers,
    "Content-Length": String(BODY.length),
    "Content-Type": FORM,
    "X-Amz-Date": date,
    "X-Amz-Security-Token": input.credentials.sessionToken,
    host,
  };
  const authorization = sigV4Authorization({
    method: "POST",
    path: "/",
    headers,
    body: BODY,
    region: input.region,
    service: "sts",
    credentials: input.credentials,
    amzDate: date,
  });
  return {
    url: `https://${host}`,
    method: "POST",
    body: BODY,
    headers: Object.fromEntries(
      Object.entries({ ...headers, Authorization: authorization }).map(([name, value]) => [
        name,
        [value],
      ]),
    ),
  };
}
