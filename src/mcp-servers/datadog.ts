import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ConnectionError,
  approvedOrigin,
  type ConnectionCredential,
  type Connections,
  type ConnectionView,
} from "../connections";
import { readSetting, updateSetting, type Db } from "../db";
import type { RegistryTool, ToolSource } from "../tool-registry";
import { McpServerError, type McpServer } from "./settings";
import { fetchMcpCatalog, mcpFailure, withClient, type McpConnection } from "./tools";

const SITES = ["us1", "us3", "us5", "eu1", "ap1", "ap2"] as const;
type DatadogSite = (typeof SITES)[number];
type Scope = { service: string; env: string };
type Failure = keyof typeof FAILURES | "unavailable" | "connection";

type DatadogReadTest = {
  ok: boolean;
  failure: Failure | null;
  detail: string;
  catalogOffersSearch: boolean;
  revision: number;
  connectionRevision: number;
};

export type DatadogFederation = {
  orgUuid: string;
  serviceAccount: string;
  awsConnectionId: string;
};

export type DatadogBinding = Scope & {
  site: DatadogSite;
  connectionId: string;
  revision: number;
  readTest: DatadogReadTest | null;
  federation?: DatadogFederation;
};

export type DatadogFederatedSearch = (input: {
  workspaceId: string;
  binding: DatadogBinding & { federation: DatadogFederation };
  connectionRevision: number;
  query: string;
}) => Promise<unknown>;

type DatadogOptions = {
  store: Db;
  connections: Connections;
  connection?: McpConnection;
  federated?: DatadogFederatedSearch;
  enabled?: () => Promise<boolean>;
};

export const DATADOG_PROVIDER = "datadog";
export const DATADOG_FEDERATED = "aws-workload-identity";
const TOOL = "search_datadog_monitors";
const METRIC_TOOL = "get_datadog_metric";
// 78 characters, so `<service>@<env>/<metric>` fits the 200-character grant resource
// even with 60-character service and env tags.
const METRIC_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,77}$/;
const TAG_VALUE = /^[a-z0-9][a-z0-9_./-]{0,59}$/;
const DAY = 86_400_000;
const FAILURES = {
  unauthorized:
    "Datadog refused the service access token (401). It may be revoked or expired, or it belongs to another Datadog site. Create a new token for the selected site and save it here.",
  forbidden:
    "Datadog denied the read. Give the service account MCP Read and Monitors Read, and include those scopes in its token.",
  rate_limited: "Datadog is limiting requests (429). Try again in a minute.",
  out_of_scope:
    "Datadog returned monitors, but none carry the approved service and env tags. Check the tag values saved here.",
  metrics_forbidden:
    "Datadog denied the metric read. Give the service account Metrics Read (timeseries_query), and include that scope in its token.",
  unchecked:
    "Datadog's answer was not structured data Paws can check against the approved service and environment, so Paws withheld it.",
};

const settingKey = (workspaceId: string) => `datadog.binding:${workspaceId}`;
const shared = (workspaceId: string) => ({ workspaceId, memberId: null });
const pick = (fields: Record<string, unknown>) =>
  Object.fromEntries(["name", "status", "type", "priority"].map((key) => [key, fields[key]]));
const resourceOf = (scope: Scope) => `${scope.service}@${scope.env}`;
export const datadogOrigin = (site: DatadogSite) =>
  site === "us1"
    ? "https://mcp.datadoghq.com"
    : site === "eu1"
      ? "https://mcp.datadoghq.eu"
      : `https://mcp.${site}.datadoghq.com`;
export const datadogRestOrigin = (site: DatadogSite) =>
  site === "us1"
    ? "https://api.datadoghq.com"
    : site === "eu1"
      ? "https://api.datadoghq.eu"
      : `https://api.${site}.datadoghq.com`;
export const bindingOrigin = (binding: Pick<DatadogBinding, "site" | "federation">) =>
  binding.federation ? datadogRestOrigin(binding.site) : datadogOrigin(binding.site);
const server = (site: DatadogSite): McpServer => ({
  id: DATADOG_PROVIDER,
  name: "Datadog",
  url: `${datadogOrigin(site)}/v1/mcp`,
  headerNames: ["Authorization"],
  allowedTools: [],
  readOnlyTools: [],
  slackChannel: false,
  enabled: true,
  catalog: null,
});

type ReadError = Error & { failure: Failure };
const readError = (failure: Failure, message: string): ReadError =>
  Object.assign(new Error(message), { failure });

function parseObject(text: string | null): object | null {
  try {
    const parsed: unknown = text === null ? null : JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

export async function readDatadogBinding(store: Db, workspaceId: string) {
  const stored = parseObject(await readSetting(store, settingKey(workspaceId)));
  const binding = stored as Partial<DatadogBinding> | null;
  const federation = binding?.federation;
  const whole =
    SITES.includes(binding?.site as DatadogSite) &&
    typeof binding?.connectionId === "string" &&
    typeof binding.service === "string" &&
    typeof binding.env === "string" &&
    (federation === undefined ||
      [federation.orgUuid, federation.serviceAccount, federation.awsConnectionId].every(
        (value) => typeof value === "string",
      ));
  return whole ? (binding as DatadogBinding) : null;
}

export async function writeDatadogBinding(
  store: Db,
  workspaceId: string,
  revision: number,
  next: DatadogBinding | null,
): Promise<boolean> {
  let written = false;
  await updateSetting(store, settingKey(workspaceId), (stored) => {
    const current = parseObject(stored) as DatadogBinding | null;
    if ((current?.revision ?? 0) !== revision) return stored ?? "null";
    written = true;
    return JSON.stringify(next);
  });
  return written;
}

function fail(message: string): never {
  throw new McpServerError(message);
}

export function parseDatadogSetup(body: Record<string, unknown>, now: number) {
  const site = body.site as DatadogSite;
  if (!SITES.includes(site)) fail(`site must be one of ${SITES.join(", ")}.`);
  if (body.confirmServiceAccount !== true)
    fail(
      "Confirm that the token belongs to a Datadog service account with only MCP Read and Monitors Read. Paws never shares a person's token or OAuth consent.",
    );
  const [service, env] = [body.service, body.env].map((value) =>
    typeof value === "string" ? value.trim().toLowerCase() : "",
  ) as [string, string];
  if (!TAG_VALUE.test(service) || !TAG_VALUE.test(env))
    fail("service and env must each be one Datadog tag value, without wildcards.");
  if (body.accessToken === undefined) return { site, service, env, secret: null };
  const token = typeof body.accessToken === "string" ? body.accessToken.trim() : "";
  if (token === "" || token.length > 4096 || /\s/.test(token))
    fail("accessToken must be one service access token.");
  if (/^[0-9a-f]{32}$/i.test(token))
    fail("This looks like a Datadog API key, which can't scope reads. Use a service access token.");
  if (/^[0-9a-f]{40}$/i.test(token))
    fail("This looks like a Datadog application key. Use a service access token with an expiry.");
  const expiresAt =
    typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : body.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
    fail("expiresAt must be the token's future expiry date. Paws only accepts expiring tokens.");
  return { site, service, env, secret: { accessToken: token, expiresAt } };
}

function datadogProblem(
  binding: DatadogBinding | null,
  view: ConnectionView | null,
  requireReadTest = true,
): string | null {
  if (binding === null) return "Connect Datadog first.";
  if (view?.state !== "active")
    return `The service access token is ${view?.state ?? "missing"}. Create a new one in Datadog and save it here to reconnect.`;
  if (view.owner !== "workspace" || approvedOrigin(view.endpoint) !== bindingOrigin(binding))
    return binding.federation
      ? "Save the AWS federation setup again for the selected site."
      : "Use a workspace service access token for the selected site.";
  const test = binding.readTest;
  if (!requireReadTest) return null;
  if (test === null) return "Run a read test before agents can use Datadog.";
  if (test.revision !== binding.revision || test.connectionRevision !== view.revision)
    return "The setup or token changed since the last read test. Run it again.";
  return test.ok ? null : test.detail;
}

function headers(credential: ConnectionCredential) {
  if (credential.kind !== "secret") throw readError("connection", "No token is saved.");
  return { Authorization: `Bearer ${credential.accessToken}` };
}

function classify(site: DatadogSite, error: unknown, timeoutMs?: number): ReadError {
  if (error instanceof Error && "failure" in error) return error as ReadError;
  if (error instanceof ConnectionError) return readError("connection", error.message);
  const codes = { 401: "unauthorized", 403: "forbidden", 429: "rate_limited" } as const;
  const failure =
    error instanceof StreamableHTTPError ? codes[error.code as keyof typeof codes] : undefined;
  return failure === undefined
    ? readError("unavailable", mcpFailure(server(site), error, timeoutMs))
    : readError(failure, FAILURES[failure]);
}

function tagged(raw: unknown, scope: Scope): boolean {
  const tags = (Array.isArray(raw) ? raw : []).map((tag) => String(tag).trim().toLowerCase());
  return tags.includes(`service:${scope.service}`) && tags.includes(`env:${scope.env}`);
}

async function searchMonitors(
  binding: DatadogBinding,
  credential: ConnectionCredential,
  options: Pick<DatadogOptions, "connection" | "federated"> & { workspaceId: string },
) {
  const query = `service:${binding.service} env:${binding.env}`;
  const { federation } = binding;
  if (federation !== undefined) {
    if (credential.kind !== "secret" || credential.accessToken !== DATADOG_FEDERATED)
      throw readError("connection", "This connection is not the AWS federation setup.");
    if (options.federated === undefined)
      throw readError("unavailable", "AWS federation is not available in this Paws process.");
    let list: unknown;
    try {
      list = await options.federated({
        workspaceId: options.workspaceId,
        binding: { ...binding, federation },
        connectionRevision: credential.revision,
        query,
      });
    } catch (error) {
      throw classify(binding.site, error);
    }
    if (!Array.isArray(list)) throw readError("unchecked", FAILURES.unchecked);
    return scoped(binding, list);
  }
  const connection = options.connection ?? {};
  let answer: Record<string, unknown>;
  try {
    answer = await withClient(server(binding.site), headers(credential), connection, (client) =>
      client.callTool({ name: TOOL, arguments: { query } }),
    );
  } catch (error) {
    throw classify(binding.site, error, connection.timeoutMs);
  }
  const parts = Array.isArray(answer.content) ? (answer.content as { text?: unknown }[]) : [];
  const texts = parts.map((part) => (typeof part.text === "string" ? part.text : ""));
  if (answer.isError === true) {
    if (/permission|forbidden|not authori[sz]ed/i.test(texts.join(" ")))
      throw readError("forbidden", FAILURES.forbidden);
    throw readError("unavailable", "Datadog answered the read with an error.");
  }
  const list = texts
    .map((text) => parseObject(text) as Record<string, unknown> | null)
    .map((parsed) => (Array.isArray(parsed) ? parsed : (parsed?.monitors ?? parsed?.data)))
    .find(Array.isArray);
  if (list === undefined) throw readError("unchecked", FAILURES.unchecked);
  return scoped(binding, list);
}

function scoped(binding: DatadogBinding, list: unknown[]) {
  const monitors: Record<string, unknown>[] = [];
  let withheld = 0;
  for (const entry of list as Record<string, unknown>[]) {
    const fields = (entry?.attributes ?? entry ?? {}) as Record<string, unknown>;
    if (!tagged(fields.tags, binding)) withheld++;
    else monitors.push({ id: entry?.id ?? fields.id, ...pick(fields) });
  }
  return { service: binding.service, env: binding.env, monitors, withheld };
}

export async function testDatadogRead(
  input: DatadogOptions & { workspaceId: string },
): Promise<DatadogReadTest> {
  const binding = await readDatadogBinding(input.store, input.workspaceId);
  if (binding === null) throw new McpServerError("Connect Datadog first.");
  const connection = input.connection ?? {};
  const view = await input.connections
    .get(shared(input.workspaceId), binding.connectionId)
    .catch(() => null);
  const test: DatadogReadTest = {
    ok: false,
    failure: null,
    detail: "",
    catalogOffersSearch: false,
    revision: binding.revision,
    connectionRevision: view?.revision ?? -1,
  };
  try {
    const problem = datadogProblem(binding, view, false);
    if (problem !== null) throw readError("connection", problem);
    const credential = await input.connections.read(
      shared(input.workspaceId),
      binding.connectionId,
      bindingOrigin(binding),
    );
    test.connectionRevision = credential.revision;
    if (binding.federation === undefined) {
      const listed = await fetchMcpCatalog(server(binding.site), headers(credential), connection);
      const tool = listed.tools.find((entry) => entry.name === TOOL);
      const properties = tool?.inputSchema.properties as Record<string, { type?: unknown }>;
      test.catalogOffersSearch =
        tool?.readOnlyHint === true &&
        tool.destructiveHint !== true &&
        properties?.query?.type === "string";
      if (!test.catalogOffersSearch)
        throw readError("unavailable", `Datadog's tool list offers no read-only ${TOOL}.`);
    }
    const answer = await searchMonitors(binding, credential, input);
    if (answer.monitors.length === 0 && answer.withheld > 0)
      throw readError("out_of_scope", FAILURES.out_of_scope);
    test.ok = true;
    test.detail = `Datadog answered a real monitor search for ${resourceOf(binding)}: ${answer.monitors.length} in scope, ${answer.withheld} withheld.`;
  } catch (error) {
    const read = classify(binding.site, error, connection.timeoutMs);
    test.failure = read.failure;
    test.detail = read.message;
  }
  const next = { ...binding, readTest: test };
  if (!(await writeDatadogBinding(input.store, input.workspaceId, binding.revision, next)))
    throw new McpServerError("The Datadog setup changed during the read test. Run it again.");
  return test;
}

function tagsOf(series: Record<string, unknown>): string[] {
  const listed = series.tag_set ?? series.group_tags ?? series.tags;
  const raw = Array.isArray(listed)
    ? listed
    : typeof series.scope === "string"
      ? series.scope.split(",")
      : [];
  return raw.map((tag) => String(tag).trim().toLowerCase());
}

/** Keeps the one group whose service and env tags are exactly the approved scope. */
function inScope(series: Record<string, unknown>, scope: Scope): boolean {
  const tags = tagsOf(series);
  const values = (key: string) => tags.filter((tag) => tag.startsWith(`${key}:`));
  const [services, envs] = [values("service"), values("env")];
  return (
    services.length === 1 &&
    envs.length === 1 &&
    services[0] === `service:${scope.service}` &&
    envs[0] === `env:${scope.env}`
  );
}

const SAMPLES = ["pointlist", "values"];

/** Reads samples from `pointlist` pairs or a `values` list, which hosted MCP sends comma-separated. */
function samples(series: Record<string, unknown>): number[] {
  const raw = Array.isArray(series.pointlist)
    ? series.pointlist.map((point: unknown) => (Array.isArray(point) ? point[1] : null))
    : typeof series.values === "string"
      ? series.values.split(",").map((value) => value.trim())
      : Array.isArray(series.values)
        ? series.values
        : [];
  return raw
    .map((value: unknown) =>
      typeof value === "string" && value !== "" && value !== "null" ? Number(value) : value,
    )
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

/** Parses each text part as JSON, or the JSON inside hosted MCP's `<JSON_DATA>` wrapper. */
function jsonParts(texts: string[]): unknown[] {
  return texts.flatMap((text) => {
    const whole = parseObject(text);
    if (whole !== null) return [whole];
    const wrapped = [...text.matchAll(/<JSON_DATA>([\s\S]*?)<\/JSON_DATA>/g)];
    return wrapped.map((match) => parseObject(match[1]!.trim())).filter((found) => found !== null);
  });
}

/** Collects objects that carry samples, without descending into them. */
function seriesIn(value: unknown, depth = 0, found: Record<string, unknown>[] = []) {
  if (depth > 5 || typeof value !== "object" || value === null) return found;
  if (!Array.isArray(value) && SAMPLES.some((key) => key in value)) {
    found.push(value as Record<string, unknown>);
    return found;
  }
  for (const child of Object.values(value)) seriesIn(child, depth + 1, found);
  return found;
}

function aggregate(series: Record<string, unknown>) {
  const values = samples(series);
  if (values.length === 0) return { points: 0, min: null, max: null, avg: null, last: null };
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    points: values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    avg: sum / values.length,
    last: values.at(-1)!,
  };
}

async function summarizeDatadogMetric(
  binding: DatadogBinding,
  credential: ConnectionCredential,
  input: { metric: string; hours: number; connection?: McpConnection },
) {
  if (binding.federation !== undefined)
    throw readError("unavailable", "Metric summaries need the service access token setup.");
  if (!METRIC_NAME.test(input.metric)) throw readError("unchecked", "Name one metric.");
  const query = `avg:${input.metric}{service:${binding.service},env:${binding.env}} by {service,env}`;
  const [from, to] = [`now-${input.hours}h`, "now"];
  const connection = input.connection ?? {};
  let answer: Record<string, unknown>;
  try {
    answer = await withClient(server(binding.site), headers(credential), connection, (client) =>
      client.callTool({ name: METRIC_TOOL, arguments: { queries: [query], from, to } }),
    );
  } catch (error) {
    const read = classify(binding.site, error, connection.timeoutMs);
    throw read.failure === "forbidden" ? readError("forbidden", FAILURES.metrics_forbidden) : read;
  }
  const parts = Array.isArray(answer.content) ? (answer.content as { text?: unknown }[]) : [];
  const texts = parts.map((part) => (typeof part.text === "string" ? part.text : ""));
  if (answer.isError === true) {
    if (/permission|forbidden|not authori[sz]ed/i.test(texts.join(" ")))
      throw readError("forbidden", FAILURES.metrics_forbidden);
    throw readError("unavailable", "Datadog answered the metric read with an error.");
  }
  const parsed = jsonParts(texts);
  if (parsed.length === 0) throw readError("unchecked", FAILURES.unchecked);
  const summaries = [];
  let withheld = 0;
  for (const series of seriesIn(parsed)) {
    if (inScope(series, binding)) summaries.push(aggregate(series));
    else withheld++;
  }
  const { service, env } = binding;
  return { service, env, metric: input.metric, hours: input.hours, summaries, withheld };
}

export function datadogStatus(
  binding: DatadogBinding | null,
  view: ConnectionView | null,
  now: number,
) {
  const expiresInDays = view?.expiresAt == null ? null : Math.floor((view.expiresAt - now) / DAY);
  const guidance =
    binding !== null && view?.state !== "active"
      ? "Reconnect: create a new service access token in Datadog for the same service account, save it here, then run the read test."
      : expiresInDays !== null && expiresInDays < 14
        ? `The token expires in ${Math.max(0, expiresInDays)} days. Rotate it: create a new service access token, save it here, run the read test, then revoke the old token in Datadog.`
        : null;
  const endpoint = (found: DatadogBinding) =>
    found.federation ? `${datadogRestOrigin(found.site)}/api` : server(found.site).url;
  return {
    identity: binding?.federation
      ? `AWS workload identity federation: Datadog maps the verified AWS role to service account ${binding.federation.serviceAccount} and issues short-lived REST tokens. Paws stores no Datadog secret and never uses a personal account.`
      : "Service access token for a workspace service account. Datadog OAuth identifies one person, so Paws never uses a personal token or OAuth consent for shared reads.",
    connected: binding && { ...binding, endpoint: endpoint(binding), expiresInDays },
    blocked: datadogProblem(binding, view),
    guidance,
  };
}

export function datadogToolSource(options: DatadogOptions): ToolSource {
  const enabled = () => (options.enabled ?? (async () => true))().catch(() => false);
  return {
    id: DATADOG_PROVIDER,
    async tools(context) {
      if (!(await enabled())) return [];
      const owner = shared(context.workspaceId);
      const binding = await readDatadogBinding(options.store, context.workspaceId);
      const view = await options.connections
        .get(owner, binding?.connectionId ?? "")
        .catch(() => null);
      if (binding === null || datadogProblem(binding, view) !== null) return [];
      const search = {
        operation: "datadog.search_monitors",
        description: `Search Datadog monitors for ${resourceOf(binding)}. Returns each monitor's id, name, status, type and priority.`,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        resource: () => resourceOf(binding),
        origin: bindingOrigin(binding),
        fields: "service env monitors withheld id name status type priority".split(" "),
        async invoke({ resource, credential }) {
          if (resource !== resourceOf(binding)) throw new Error("Not the approved scope.");
          return searchMonitors(binding, credential, {
            ...options,
            workspaceId: context.workspaceId,
          });
        },
      } satisfies RegistryTool;
      if (binding.federation !== undefined) return [search];
      const metricResource = (args: Record<string, unknown>) =>
        typeof args.metric === "string" && METRIC_NAME.test(args.metric)
          ? `${resourceOf(binding)}/${args.metric}`
          : null;
      const summary: RegistryTool = {
        operation: "datadog.summarize_metric",
        description: `Summarize one admin-approved Datadog metric for ${resourceOf(binding)}: min, max, avg and last over the past hours. Name the metric of an approved resource <service>@<env>/<metric>.`,
        inputSchema: {
          type: "object",
          properties: {
            metric: { type: "string", pattern: METRIC_NAME.source },
            hours: { type: "integer", minimum: 1, maximum: 24 },
          },
          required: ["metric"],
          additionalProperties: false,
        },
        resource: metricResource,
        origin: bindingOrigin(binding),
        fields: "service env metric hours summaries withheld points min max avg last".split(" "),
        async invoke({ args, resource, credential }) {
          if (resource !== metricResource(args)) throw new Error("Not an approved metric.");
          // The admin may switch MCP servers off or change the approved scope after this
          // turn bound its tools, or while Datadog is answering: check before and after.
          const stillApproved = async () => {
            const current = await readDatadogBinding(options.store, context.workspaceId);
            const latest = await options.connections
              .get(owner, binding.connectionId)
              .catch(() => null);
            if (
              !(await enabled()) ||
              current?.revision !== binding.revision ||
              current.connectionId !== binding.connectionId ||
              resourceOf(current) !== resourceOf(binding) ||
              datadogProblem(current, latest) !== null
            )
              throw new Error("The approved Datadog scope changed.");
          };
          await stillApproved();
          const hours = typeof args.hours === "number" ? args.hours : 1;
          const answer = await summarizeDatadogMetric(binding, credential, {
            metric: String(args.metric),
            hours,
            ...(options.connection && { connection: options.connection }),
          });
          await stillApproved();
          return answer;
        },
      };
      return [search, summary];
    },
  };
}
