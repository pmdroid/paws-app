import { AwsConnectionError, checkRole, roleName, type AwsRole } from "../aws-connection";

export const DATADOG_SITES = ["us1", "us3", "us5", "eu1", "ap1", "ap2", "uk1"] as const;
export type DatadogSite = (typeof DATADOG_SITES)[number];

export type DatadogFederationConfig = {
  site: DatadogSite;
  orgUuid: string;
  serviceAccount: string;
  service: string;
  env: string;
  role: AwsRole;
};

export class DatadogFederationError extends Error {
  override name = "DatadogFederationError";
}

const TAG_VALUE = /^[a-z0-9][a-z0-9_./-]{0,59}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{1,63}$/;
const GOVERNMENT = new Set(["us1-fed", "us2-fed", "gov", "ddog-gov"]);

export const NO_FEDERATION_FALLBACK =
  "Connect Datadog with a scoped service access token instead: create an expiring token for the same service account with only Monitors Read and save it in Paws's Datadog token connection (Settings › Datadog). Paws never switches to a token, or to a person's account, on its own.";

export function datadogApiOrigin(site: DatadogSite): string {
  if (site === "us1") return "https://api.datadoghq.com";
  if (site === "eu1") return "https://api.datadoghq.eu";
  return `https://api.${site}.datadoghq.com`;
}

export const resourceOf = (config: { service: string; env: string }) =>
  `${config.service}@${config.env}`;

export function sessionArn(role: AwsRole, connectionId: string): string {
  const session = `paws-${connectionId}`.slice(0, 64);
  return `arn:aws:sts::${role.accountId}:assumed-role/${roleName(role.roleArn)}/${session}`;
}

function fail(message: string): never {
  throw new DatadogFederationError(message);
}

export function checkFederation(input: unknown): DatadogFederationConfig {
  const value = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const site = typeof value.site === "string" ? value.site.trim().toLowerCase() : "";
  if (GOVERNMENT.has(site))
    fail(`Datadog for Government doesn't offer AWS identity mappings. ${NO_FEDERATION_FALLBACK}`);
  if (!DATADOG_SITES.includes(site as DatadogSite))
    fail(`site must be one of ${DATADOG_SITES.join(", ")}.`);
  const orgUuid = typeof value.orgUuid === "string" ? value.orgUuid.trim().toLowerCase() : "";
  if (!UUID.test(orgUuid))
    fail("orgUuid must be the Datadog organization's UUID from Organization Settings.");
  const serviceAccount =
    typeof value.serviceAccount === "string" ? value.serviceAccount.trim().toLowerCase() : "";
  if (!UUID.test(serviceAccount) && !EMAIL.test(serviceAccount))
    fail("serviceAccount must be the Datadog service account's UUID or email address.");
  if (value.confirmServiceAccount !== true)
    fail(
      "Confirm that the identity mapping points at a Datadog service account with only Monitors Read. Paws never reads through a person's account.",
    );
  const [service, env] = [value.service, value.env].map((entry) =>
    typeof entry === "string" ? entry.trim().toLowerCase() : "",
  ) as [string, string];
  if (!TAG_VALUE.test(service) || !TAG_VALUE.test(env))
    fail("service and env must each be one Datadog tag value, without wildcards.");
  let role: AwsRole;
  try {
    role = checkRole(value);
  } catch (error) {
    if (error instanceof AwsConnectionError) fail(error.message);
    throw error;
  }
  return { site: site as DatadogSite, orgUuid, serviceAccount, service, env, role };
}
