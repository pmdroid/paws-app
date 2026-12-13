import { readSlackAgentGate } from "../config";
import { ConnectionError } from "../connections";
import {
  DatadogFederationError,
  openDatadogFederation,
  type DatadogFederation,
} from "../datadog-federation";
import type { Db } from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { homeConnections } from "./connections";
import { slackAgentRouteClosed } from "./experimental";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const DATADOG_FEDERATION_SETTINGS_PATH = "/api/settings/datadog-federation";
const TEST_PATH = "/api/settings/datadog-federation/test";

const METHODS: Record<string, readonly string[]> = {
  [DATADOG_FEDERATION_SETTINGS_PATH]: ["GET", "PUT", "DELETE"],
  [TEST_PATH]: ["POST"],
};

const opened = new WeakMap<Db, Map<string, DatadogFederation>>();

export function homeDatadogFederation(home: string, db: Db): DatadogFederation {
  const byHome = opened.get(db) ?? new Map<string, DatadogFederation>();
  opened.set(db, byHome);
  const existing = byHome.get(home);
  if (existing !== undefined) return existing;
  const federation = openDatadogFederation({
    db,
    connections: homeConnections(home, db),
    enabled: async () => (await readSlackAgentGate(home)).enabled,
  });
  byHome.set(home, federation);
  return federation;
}

export type DatadogFederationSettingsOptions = {
  home: string;
  federation: DatadogFederation;
  workspaceId: string;
  csrfToken: string;
  audit: (action: string, subject: string) => Promise<void>;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
};

export async function handleDatadogFederationSettingsRequest(
  request: Request,
  options: DatadogFederationSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const allowed = METHODS[path];
  if (allowed === undefined) return null;
  const closed = await slackAgentRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Datadog settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage Datadog." }, 403);
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const { federation, workspaceId } = options;
  const actor = options.userId ?? null;
  const audit = (subject: string) => options.audit("settings.datadog-federation", subject);
  try {
    if (request.method === "GET") return json(await federation.status(workspaceId));
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return json({ error: "CSRF token missing" }, 403);
    if (path === TEST_PATH) {
      const result = await federation.test(workspaceId);
      await audit(
        `Datadog federation read test: ${result.ok ? "passed" : (result.failure ?? "failed")}`,
      );
      return json(await federation.status(workspaceId));
    }
    if (request.method === "DELETE") {
      await federation.disconnect(workspaceId, actor);
      await audit("Disconnected Datadog federation");
      return json(await federation.status(workspaceId));
    }
    const body = await readJson(request).catch(() => null);
    if (!isRecord(body)) return json({ error: "Expected a JSON object of at most 128 KiB" }, 400);
    const saved = await federation.save(workspaceId, body, actor);
    const { site, service, env, role } = saved.connected!;
    await audit(`Saved Datadog federation ${site} for ${service}@${env} through ${role.roleArn}`);
    return json(saved);
  } catch (error) {
    if (error instanceof DatadogFederationError) return json({ error: error.message }, 400);
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}
