import {
  AwsConnectionError,
  newExternalId,
  openAwsSessions,
  sdkAwsApi,
  type AwsApi,
} from "../aws-connection";
import {
  ConnectionError,
  approvedOrigin,
  type ConnectionCredential,
  type Connections,
  type ConnectionView,
} from "../connections";
import { readSetting, updateSetting, type Db } from "../db";
import { journalCaught } from "../journal";
import type { ToolSource } from "../tool-registry";
import { DatadogApiError, httpDatadogRestApi, type DatadogFetch, type DatadogRestApi } from "./api";
import {
  DATADOG_SITES,
  DatadogFederationError,
  NO_FEDERATION_FALLBACK,
  checkFederation,
  datadogApiOrigin,
  resourceOf,
  sessionArn,
  type DatadogFederationConfig,
} from "./config";
import {
  DatadogFederationAccessError,
  classifyDatadog,
  openDatadogTokens,
  type FederationFailure,
} from "./tokens";

export const DATADOG_PROVIDER = "datadog";
export const SEARCH_MONITORS = "datadog.search_monitors";
export const MONITOR_FIELDS = "service env monitors withheld id name status type priority".split(
  " ",
);

export type DatadogFederationReadTest = {
  ok: boolean;
  failure: FederationFailure | null;
  detail: string;
  revision: number;
  connectionRevision: number;
  at: number;
};

type Binding = {
  config: DatadogFederationConfig;
  connectionId: string;
  revision: number;
  readTest: DatadogFederationReadTest | null;
};
type StoredBinding = Omit<Binding, "readTest">;

export type DatadogFederation = {
  status(workspaceId: string): Promise<DatadogFederationStatus>;
  save(
    workspaceId: string,
    input: unknown,
    actorId: string | null,
  ): Promise<DatadogFederationStatus>;
  test(workspaceId: string): Promise<DatadogFederationReadTest>;
  disconnect(workspaceId: string, actorId: string | null): Promise<void>;
  source(): ToolSource;
};

export type DatadogFederationStatus = ReturnType<typeof describe>;

const settingKey = (workspaceId: string) => `datadog.federation:${workspaceId}`;
// The read test lives under its own key and names the setup revision it tested, so a slow
// test can never overwrite a newer setup, and a stale result never matches it.
const testKey = (workspaceId: string) => `datadog.federation.test:${workspaceId}`;
const shared = (workspaceId: string) => ({ workspaceId, memberId: null });
const pick = (fields: Record<string, unknown>) =>
  Object.fromEntries(["name", "status", "type", "priority"].map((key) => [key, fields[key]]));

function parse(stored: string | null): { revision: number; binding: StoredBinding | null } {
  let value: unknown = null;
  try {
    value = stored === null ? null : JSON.parse(stored);
  } catch {
    value = null;
  }
  const record = (
    typeof value === "object" && value !== null ? value : {}
  ) as Partial<StoredBinding>;
  const revision = Number.isSafeInteger(record.revision) ? record.revision! : 0;
  if (typeof record.connectionId !== "string") return { revision, binding: null };
  try {
    const config = checkFederation({
      ...record.config,
      ...record.config?.role,
      confirmServiceAccount: true,
    });
    return { revision, binding: { config, connectionId: record.connectionId, revision } };
  } catch {
    return { revision, binding: null };
  }
}

async function readBinding(db: Db, workspaceId: string) {
  const { revision, binding } = parse(await readSetting(db, settingKey(workspaceId)));
  if (binding === null) return { revision, binding: null };
  let readTest: DatadogFederationReadTest | null = null;
  try {
    readTest = JSON.parse((await readSetting(db, testKey(workspaceId))) ?? "null");
  } catch {
    readTest = null;
  }
  return { revision, binding: { ...binding, readTest } satisfies Binding };
}

async function writeBinding(
  db: Db,
  workspaceId: string,
  expected: number,
  next: StoredBinding | { revision: number },
): Promise<boolean> {
  let written = false;
  await updateSetting(db, settingKey(workspaceId), (stored) => {
    if (parse(stored).revision !== expected) return stored ?? "null";
    written = true;
    return JSON.stringify(next);
  });
  return written;
}

function problem(
  binding: Binding | null,
  view: ConnectionView | null,
  requireReadTest = true,
): string | null {
  if (binding === null) return "Connect Datadog through AWS first.";
  if (view?.state !== "active")
    return `The federated Datadog connection is ${view?.state ?? "missing"}. Save the setup again to reconnect.`;
  if (
    view.owner !== "workspace" ||
    view.identityKind !== "workload_identity" ||
    approvedOrigin(view.endpoint) !== datadogApiOrigin(binding.config.site)
  )
    return "The connection doesn't match the selected Datadog site.";
  if (!requireReadTest) return null;
  const test = binding.readTest;
  if (test === null) return "Run a read test before agents can use Datadog.";
  if (test.revision !== binding.revision || test.connectionRevision !== view.revision)
    return "The setup or connection changed since the last read test. Run it again.";
  return test.ok ? null : test.detail;
}

function tagged(raw: unknown, scope: { service: string; env: string }): boolean {
  const tags = (Array.isArray(raw) ? raw : []).map((tag) => String(tag).trim().toLowerCase());
  const services = tags.filter((tag) => tag.startsWith("service:"));
  const envs = tags.filter((tag) => tag.startsWith("env:"));
  return (
    services.length > 0 &&
    envs.length > 0 &&
    services.every((tag) => tag === `service:${scope.service}`) &&
    envs.every((tag) => tag === `env:${scope.env}`)
  );
}

async function searchMonitors(
  api: DatadogRestApi,
  config: DatadogFederationConfig,
  accessToken: string,
  signal?: AbortSignal,
) {
  const query = `service:${config.service} env:${config.env}`;
  const list = await api
    .searchMonitors({
      site: config.site,
      accessToken,
      query,
      ...(signal === undefined ? {} : { signal }),
    })
    .catch((error: unknown) => {
      if (error instanceof DatadogApiError && error.status === 401) throw error;
      throw classifyDatadog(error);
    });
  const monitors: Record<string, unknown>[] = [];
  let withheld = 0;
  for (const entry of list as Record<string, unknown>[]) {
    const fields = (entry ?? {}) as Record<string, unknown>;
    if (!tagged(fields.tags, config)) withheld++;
    else monitors.push({ id: fields.id, ...pick(fields) });
  }
  return { service: config.service, env: config.env, monitors, withheld };
}

function steps(binding: Binding | null) {
  const role = binding?.config.role;
  const account = role?.accountId ?? "your AWS account";
  const arn =
    binding === null
      ? "arn:aws:sts::<account>:assumed-role/<role name>/paws-<connection id, shown after saving>"
      : sessionArn(binding.config.role, binding.connectionId);
  const who = binding?.config.serviceAccount ?? "the service account's UUID or email";
  return [
    `Add ${account} to Datadog's AWS integration. Datadog can't verify the role otherwise.`,
    "Create a Datadog service account with only the Monitors Read permission.",
    `Create the IAM role yourself and let the Paws workload assume it with external ID ${role?.externalId ?? "(issued when you save)"}. The role needs no permissions for this; GetCallerIdentity is always allowed. Paws never creates or changes AWS roles.`,
    `In Datadog, create an AWS identity mapping (POST /api/v2/cloud_auth/aws/persona_mapping) with arn_pattern ${arn} and account_identifier ${who}.`,
    "Run the read test. Paws checks the site, the organization and that Datadog mapped the role to that service account, then runs one real monitor search.",
  ];
}

function describe(binding: Binding | null, view: ConnectionView | null) {
  return {
    identity:
      "AWS workload identity federation. Paws assumes your AWS role, signs an STS GetCallerIdentity request and exchanges it for a short-lived Datadog token for one service account. Paws stores no Datadog key.",
    eligibility: {
      sites: [...DATADOG_SITES],
      requirements: [
        "Paws runs on AWS and can assume a role in your account.",
        "Your Datadog organization is on a commercial site; Datadog for Government has no AWS identity mappings.",
        "The AWS account is in Datadog's AWS integration and an identity mapping names the service account.",
      ],
      fallback: NO_FEDERATION_FALLBACK,
      restOnly:
        "Federated tokens read Datadog's REST API only. Paws doesn't use them with Datadog's hosted MCP server.",
    },
    connected:
      binding === null
        ? null
        : {
            ...binding.config,
            connectionId: binding.connectionId,
            revision: binding.revision,
            endpoint: datadogApiOrigin(binding.config.site),
            roleSessionArn: sessionArn(binding.config.role, binding.connectionId),
            resource: resourceOf(binding.config),
            readTest: binding.readTest,
          },
    blocked: problem(binding, view),
    steps: steps(binding),
  };
}

export function openDatadogFederation(options: {
  db: Db;
  connections: Connections;
  aws?: AwsApi;
  enabled: () => Promise<boolean>;
  fetch?: DatadogFetch;
  now?: () => number;
}): DatadogFederation {
  const { db, connections } = options;
  const now = options.now ?? Date.now;
  const api = httpDatadogRestApi({ now, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const tokens = openDatadogTokens({
    sessions: openAwsSessions({ api: options.aws ?? sdkAwsApi(), now }),
    api,
    now,
  });

  const gate = async () => {
    if (!(await options.enabled().catch(() => false)))
      throw new DatadogFederationError(
        "Slack agent and connections are turned off in Experimental settings.",
      );
  };

  async function current(workspaceId: string) {
    const { revision, binding } = await readBinding(db, workspaceId);
    const view =
      binding === null
        ? null
        : await connections.get(shared(workspaceId), binding.connectionId).catch(() => null);
    return { revision, binding, view };
  }

  async function read(
    workspaceId: string,
    binding: Binding,
    credential: ConnectionCredential,
    signal?: AbortSignal,
  ) {
    if (credential.kind !== "federated" || credential.id !== binding.connectionId)
      throw new DatadogFederationError("The connection is not the federated Datadog connection.");
    await gate();
    const key = { workspaceId, connectionId: binding.connectionId, revision: credential.revision };
    return tokens.use(
      key,
      binding.config,
      (accessToken) => searchMonitors(api, binding.config, accessToken, signal),
      signal,
    );
  }

  async function status(workspaceId: string) {
    await gate();
    const { binding, view } = await current(workspaceId);
    return describe(binding, view);
  }

  return {
    status,

    async save(workspaceId, input, actorId) {
      await gate();
      const owner = shared(workspaceId);
      const { revision, binding, view } = await current(workspaceId);
      const role = (typeof input === "object" && input !== null ? input : {}) as Record<
        string,
        unknown
      >;
      const config = checkFederation({
        ...role,
        externalId: role.externalId ?? binding?.config.role.externalId ?? newExternalId(),
      });
      const origin = datadogApiOrigin(config.site);
      const live = view !== null && view.state === "active" ? view : null;
      let connectionId: string;
      let created = false;
      if (live !== null) {
        if (approvedOrigin(live.endpoint) !== origin)
          throw new ConnectionError("Disconnect Datadog before you change its site.", 409);
        connectionId = live.id;
      } else {
        connectionId = (
          await connections.federate(owner, {
            provider: DATADOG_PROVIDER,
            source: "aws",
            endpoint: origin,
            actorId,
          })
        ).id;
        created = true;
      }
      const next: StoredBinding = { config, connectionId, revision: revision + 1 };
      if (!(await writeBinding(db, workspaceId, revision, next))) {
        if (created)
          await connections
            .disconnect(owner, connectionId, actorId)
            .catch((error: unknown) => journalCaught(error, "datadog-federation.save", null));
        throw new ConnectionError("The Datadog setup changed. Reload and try again.", 409);
      }
      tokens.forget(connectionId);
      return status(workspaceId);
    },

    async test(workspaceId) {
      await gate();
      const { binding, view } = await current(workspaceId);
      if (binding === null) throw new ConnectionError("Datadog is not connected through AWS.", 404);
      const result: DatadogFederationReadTest = {
        ok: false,
        failure: null,
        detail: "",
        revision: binding.revision,
        connectionRevision: view?.revision ?? -1,
        at: now(),
      };
      try {
        const blocked = problem(binding, view, false);
        if (blocked !== null) throw new DatadogFederationError(blocked);
        const credential = await connections.read(
          shared(workspaceId),
          binding.connectionId,
          datadogApiOrigin(binding.config.site),
        );
        result.connectionRevision = credential.revision;
        const answer = await read(workspaceId, binding, credential);
        result.ok = true;
        result.detail = `Datadog answered a real monitor search for ${resourceOf(binding.config)} as the approved service account: ${answer.monitors.length} in scope, ${answer.withheld} withheld.`;
      } catch (error) {
        const explained =
          error instanceof DatadogFederationError ||
          error instanceof ConnectionError ||
          error instanceof AwsConnectionError;
        const refused =
          explained && !(error instanceof DatadogFederationAccessError)
            ? null
            : classifyDatadog(error);
        result.failure = error instanceof AwsConnectionError ? "role" : (refused?.failure ?? null);
        result.detail = refused?.message ?? (error as Error).message;
      }
      await updateSetting(db, testKey(workspaceId), () => JSON.stringify(result));
      return result;
    },

    async disconnect(workspaceId, actorId) {
      await gate();
      const { revision, binding } = await current(workspaceId);
      if (binding === null) return;
      tokens.forget(binding.connectionId);
      await connections
        .disconnect(shared(workspaceId), binding.connectionId, actorId)
        .catch((error: unknown) => {
          if (!(error instanceof ConnectionError && error.status === 404)) throw error;
        });
      await writeBinding(db, workspaceId, revision, { revision: revision + 1 });
    },

    source() {
      return {
        id: "datadog-federation",
        async tools(context) {
          if (!(await options.enabled().catch(() => false))) return [];
          const { binding, view } = await current(context.workspaceId);
          if (binding === null || problem(binding, view) !== null) return [];
          const resource = resourceOf(binding.config);
          return [
            {
              operation: SEARCH_MONITORS,
              description: `Search Datadog monitors for ${resource}. Returns each monitor's id, name, status, type and priority.`,
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              resource: () => resource,
              origin: datadogApiOrigin(binding.config.site),
              fields: MONITOR_FIELDS,
              async invoke(call) {
                if (call.resource !== resource) throw new Error("Not the approved scope.");
                // Reload: a tool bound before a setup change must not read with the old setup.
                const latest = await current(context.workspaceId);
                if (
                  latest.binding?.revision !== binding.revision ||
                  problem(latest.binding, latest.view) !== null
                )
                  throw new DatadogFederationError("The Datadog setup changed. Run the read test.");
                return read(context.workspaceId, latest.binding, call.credential, call.signal);
              },
            },
          ];
        },
      };
    },
  };
}
