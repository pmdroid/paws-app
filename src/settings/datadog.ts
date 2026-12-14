import { readCustomMcpConnections } from "../config";
import { ConnectionError, approvedOrigin } from "../connections";
import {
  DATADOG_PROVIDER,
  McpServerError,
  datadogOrigin,
  datadogStatus,
  parseDatadogSetup,
  readDatadogBinding,
  testDatadogRead,
  writeDatadogBinding,
} from "../mcp-servers";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";
import {
  MCP_SERVERS_SETTINGS_PATH,
  handleMcpServersSettingsRequest,
  type McpServersSettingsOptions,
} from "./mcp-servers";

export const DATADOG_SETTINGS_PATH = "/api/settings/datadog";

type DatadogSettingsOptions = McpServersSettingsOptions & { now?: () => number };

export const isMcpSettingsPath = (path: string) =>
  path.startsWith(MCP_SERVERS_SETTINGS_PATH) || path.startsWith(DATADOG_SETTINGS_PATH);

export async function handleMcpOrDatadogSettingsRequest(
  request: Request,
  options: DatadogSettingsOptions,
): Promise<Response | null> {
  return (
    (await handleDatadogSettingsRequest(request, options)) ??
    handleMcpServersSettingsRequest(request, options)
  );
}

export async function handleDatadogSettingsRequest(
  request: Request,
  options: DatadogSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const test = path === "/api/settings/datadog/test";
  if (!test && path !== DATADOG_SETTINGS_PATH) return null;
  const slackAgentAndMcpServers = await readCustomMcpConnections(options.home).catch(() => false);
  if (!slackAgentAndMcpServers) return json({ error: "Not found" }, 404);
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Datadog settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage Datadog." }, 403);
  if (!(test ? ["POST"] : ["GET", "PUT"]).includes(request.method))
    return json({ error: "Method not allowed" }, 405);
  const { workspaceId, connections, store } = options;
  if (!workspaceId || !connections) return json({ error: "Connect Linear first." }, 404);
  const now = options.now ?? Date.now;
  const owner = { workspaceId, memberId: null };
  const actorId = options.userId ?? null;
  const audit = (subject: string) => options.audit("settings.datadog", subject);
  const view = async () => {
    const binding = await readDatadogBinding(store, workspaceId);
    const held = await connections.get(owner, binding?.connectionId ?? "").catch(() => null);
    return json(datadogStatus(binding, held, now()));
  };

  if (request.method === "GET") return view();
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  try {
    const current = await readDatadogBinding(store, workspaceId);
    if (test) {
      if (current === null) return json({ error: "Datadog is not connected." }, 404);
      let outcome = "ran but was not recorded";
      try {
        outcome =
          (await testDatadogRead({ ...options, connections, workspaceId })).failure ?? "passed";
      } finally {
        await audit(`Datadog read test: ${outcome}`);
      }
      return view();
    }
    const body = await readJson(request).catch(() => null);
    if (!isRecord(body)) return json({ error: "Expected a JSON object of at most 128 KiB" }, 400);
    const setup = parseDatadogSetup(body, now());
    const origin = datadogOrigin(setup.site);
    const held = await connections.get(owner, current?.connectionId ?? "").catch(() => null);
    const live = held !== null && held.state !== "revoked" && held.state !== "disconnected";
    const sameSite = live && approvedOrigin(held.endpoint) === origin;
    let connectionId: string;
    if (setup.secret === null) {
      if (!sameSite)
        throw new McpServerError("Save a service access token created for this Datadog site.");
      connectionId = held.id;
    } else if (live) {
      const moved = sameSite
        ? held
        : await connections.moveEndpoint(owner, held.id, held.revision, origin, actorId);
      const secret = { ...setup.secret, refreshToken: null };
      connectionId = (await connections.rotate(owner, moved.id, moved.revision, secret, actorId))
        .id;
    } else
      connectionId = (
        await connections.connect(owner, {
          provider: DATADOG_PROVIDER,
          identityKind: "provider_key",
          endpoint: origin,
          secret: { ...setup.secret, refreshToken: null },
          actorId,
        })
      ).id;
    const base = current?.revision ?? 0;
    const { site, service, env } = setup;
    const next = { site, service, env, connectionId, revision: base + 1, readTest: null };
    const written = await writeDatadogBinding(store, workspaceId, base, next);
    if (!written && !live && setup.secret !== null)
      await connections
        .disconnect(owner, connectionId, actorId)
        .catch((error: unknown) => journalCaught(error, "settings.datadog", null));
    if (!written) return json({ error: "The Datadog setup changed. Reload and try again." }, 409);
    await audit(
      `Saved Datadog ${site} for ${service}@${env}${setup.secret === null ? "" : " with a new token"}`,
    );
    return view();
  } catch (error) {
    if (error instanceof McpServerError) return json({ error: error.message }, 400);
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}
