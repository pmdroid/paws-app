import { randomBytes } from "node:crypto";

export type AwsConnectionConfig = {
  roleArn: string;
  externalId: string;
  accountId: string;
  region: string;
  logGroups: string[];
  namespaces: string[];
};

export class AwsConnectionError extends Error {
  override name = "AwsConnectionError";
}

const MAX_PINNED = 20;
const ROLE_ARN =
  /^arn:aws:iam::([0-9]{12}):role\/(?:[A-Za-z0-9+=,.@_-]+\/)*([A-Za-z0-9+=,.@_-]{1,64})$/;
const ACCOUNT = /^[0-9]{12}$/;
const REGION = /^[a-z]{2}-[a-z]+-[0-9]$/;
const EXTERNAL_ID = /^paws-[0-9a-f]{32}$/;
const LOG_GROUP = /^[A-Za-z0-9._/#-]{1,180}$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._/#:-]{0,180}$/;

export function newExternalId(): string {
  return `paws-${randomBytes(16).toString("hex")}`;
}

export function roleName(roleArn: string): string {
  const match = ROLE_ARN.exec(roleArn);
  if (match === null) throw new AwsConnectionError("The role ARN is not an IAM role ARN.");
  return match[2]!;
}

function pinned(values: unknown, pattern: RegExp, what: string): string[] {
  if (!Array.isArray(values) || values.length > MAX_PINNED)
    throw new AwsConnectionError(`Name at most ${MAX_PINNED} ${what}s.`);
  for (const value of values)
    if (typeof value !== "string" || !pattern.test(value) || value.includes(".."))
      throw new AwsConnectionError(`${JSON.stringify(value)} is not a valid ${what} name.`);
  return [...new Set(values as string[])].toSorted();
}

export type AwsRole = Pick<AwsConnectionConfig, "roleArn" | "externalId" | "accountId" | "region">;

const record = (input: unknown) =>
  (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;

export function checkRole(input: unknown): AwsRole {
  const { roleArn, externalId, accountId, region } = record(input);
  if (typeof roleArn !== "string" || !ROLE_ARN.test(roleArn))
    throw new AwsConnectionError("The role ARN is not an IAM role ARN.");
  if (typeof accountId !== "string" || !ACCOUNT.test(accountId))
    throw new AwsConnectionError("The account ID is 12 digits.");
  if (ROLE_ARN.exec(roleArn)![1] !== accountId)
    throw new AwsConnectionError("The role belongs to another account.");
  if (typeof region !== "string" || !REGION.test(region) || region.startsWith("cn-"))
    throw new AwsConnectionError("The region is not a commercial AWS region.");
  if (typeof externalId !== "string" || !EXTERNAL_ID.test(externalId))
    throw new AwsConnectionError("The external ID is not one Paws issued.");
  return { roleArn, externalId, accountId, region };
}

export function checkConfig(input: unknown): AwsConnectionConfig {
  const value = record(input);
  const role = checkRole(value);
  const logGroups = pinned(value.logGroups, LOG_GROUP, "log group");
  const namespaces = pinned(value.namespaces, NAMESPACE, "namespace");
  if (!logGroups.length && !namespaces.length)
    throw new AwsConnectionError("Name at least one log group or metric namespace.");
  return { ...role, logGroups, namespaces };
}
