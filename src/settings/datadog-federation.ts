import { AwsConnectionError } from "../aws-connection";
import { ConnectionError, type Connections, type ConnectionView } from "../connections";
import {
  DatadogApiError,
  DatadogFederationAccessError,
  DatadogFederationError,
  NO_FEDERATION_FALLBACK,
  checkFederation,
  httpDatadogRestApi,
  openDatadogTokens,
  type DatadogRestApi,
  type DatadogTokens,
} from "../datadog-federation";
import type { Db } from "../db";
import { DATADOG_PROVIDER, type DatadogFederatedSearch } from "../mcp-servers";
import { AWS_PROVIDER, homeAwsSessions, readAwsRole } from "./aws-connection";

export type DatadogFederationClient = { tokens: DatadogTokens; api: DatadogRestApi };

export const FEDERATION_SETUP = `Connect AWS first. In Datadog, open Organization Settings › Identity mappings, map that AWS role to the approved service account, and give the service account Monitors Read. Then save the Datadog setup here with "auth": "federation". Paws signs an AWS caller-identity proof and reads monitors through Datadog's REST API; it stores no Datadog secret. If your Datadog site or organization doesn't offer AWS identity mappings: ${NO_FEDERATION_FALLBACK}`;

const opened = new WeakMap<Db, DatadogFederationClient>();

export function homeDatadogFederation(db: Db): DatadogFederationClient {
  const existing = opened.get(db);
  if (existing !== undefined) return existing;
  const api = httpDatadogRestApi();
  const client = { api, tokens: openDatadogTokens({ sessions: homeAwsSessions(db), api }) };
  opened.set(db, client);
  return client;
}

export function forgetDatadogTokens(db: Db, view: ConnectionView): void {
  if (view.provider === DATADOG_PROVIDER) opened.get(db)?.tokens.forget(view.id);
}

type FederationInput = {
  site: string;
  orgUuid: unknown;
  serviceAccount: unknown;
  awsConnectionId: unknown;
};

export async function federationConfig(
  db: Db,
  connections: Connections,
  workspaceId: string,
  input: FederationInput,
) {
  const owner = { workspaceId, memberId: null };
  const id = typeof input.awsConnectionId === "string" ? input.awsConnectionId : "";
  const view = await connections.get(owner, id).catch(() => null);
  const role = view?.provider === AWS_PROVIDER ? await readAwsRole(db, id) : null;
  if (role === null)
    throw new DatadogFederationError(
      "awsConnectionId must name this workspace's AWS connection. Connect AWS first; Paws never creates the role for you.",
    );
  const held = await connections.read(owner, id, `https://sts.${role.region}.amazonaws.com`);
  if (held.kind !== "secret") throw new DatadogFederationError("The AWS connection has no role.");
  return checkFederation({ ...input, ...role, externalId: held.accessToken });
}

const failed = (failure: string, message: string) => Object.assign(new Error(message), { failure });

function readFailure(error: unknown): Error {
  if (error instanceof DatadogFederationAccessError)
    return failed(
      error.failure,
      error.failure === "no_mapping" ? `${error.message} ${NO_FEDERATION_FALLBACK}` : error.message,
    );
  if (error instanceof ConnectionError)
    return failed("connection", `The AWS connection can't be used: ${error.message}`);
  if (error instanceof DatadogFederationError || error instanceof AwsConnectionError)
    return failed("connection", error.message);
  if (!(error instanceof DatadogApiError)) return failed("unavailable", "Datadog did not answer.");
  if (error.status === 401)
    return failed("unauthorized", "Datadog refused the federated token. The next read mints one.");
  if (error.status === 403)
    return failed("forbidden", "Datadog denied the read. Give the service account Monitors Read.");
  if (error.status === 429)
    return failed("rate_limited", "Datadog is limiting requests (429). Try again in a minute.");
  return failed("unavailable", `Datadog answered ${error.status}.`);
}

export function datadogFederatedSearch(options: {
  db: Db;
  connections: Connections;
  client?: DatadogFederationClient;
}): DatadogFederatedSearch {
  return async ({ workspaceId, binding, connectionRevision, query }) => {
    const { tokens, api } = options.client ?? homeDatadogFederation(options.db);
    try {
      const config = await federationConfig(options.db, options.connections, workspaceId, {
        site: binding.site,
        ...binding.federation,
      });
      const key = { workspaceId, connectionId: binding.connectionId, revision: connectionRevision };
      return await tokens.use(key, config, (accessToken) =>
        api.searchMonitors({ site: config.site, accessToken, query }),
      );
    } catch (error) {
      throw readFailure(error);
    }
  };
}
