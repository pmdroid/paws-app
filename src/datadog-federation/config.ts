import { checkRole, roleName, type AwsRole } from "../aws-connection";

export const DATADOG_SITES = ["us1", "us3", "us5", "eu1", "ap1", "ap2", "uk1"] as const;
export type DatadogSite = (typeof DATADOG_SITES)[number];

export type DatadogFederationConfig = {
  site: DatadogSite;
  orgUuid: string;
  serviceAccount: string;
  role: AwsRole;
};

export class DatadogFederationError extends Error {
  override name = "DatadogFederationError";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{1,63}$/;
const GOVERNMENT = new Set(["us1-fed", "us2-fed", "gov", "ddog-gov"]);

export const NO_FEDERATION_FALLBACK =
  "Connect Datadog with a scoped service access token instead: in Datadog, create an expiring service access token for the same service account with only MCP Read and Monitors Read, and save it in Paws's Datadog settings. Paws never switches to a token, or to a person's account, on its own.";

export function datadogApiOrigin(site: DatadogSite): string {
  if (site === "us1") return "https://api.datadoghq.com";
  if (site === "eu1") return "https://api.datadoghq.eu";
  return `https://api.${site}.datadoghq.com`;
}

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
  return { site: site as DatadogSite, orgUuid, serviceAccount, role: checkRole(value) };
}
