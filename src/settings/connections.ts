import { pawsPaths, readSlackAgentGate } from "../config";
import {
  ConnectionError,
  openConnections,
  type ConnectionOwner,
  type Connections,
} from "../connections";
import type { Db } from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, sameToken } from "./handler";

export const CONNECTIONS_SETTINGS_PATH = "/api/settings/connections";

const CONNECTION_ROUTE = /^\/api\/settings\/connections\/([0-9A-Z]+)$/;

export function homeConnections(home: string, db: Db): Connections {
  return openConnections({
    db,
    secretsDir: pawsPaths(home).secretsDir,
    enabled: async () => (await readSlackAgentGate(home)).enabled,
  });
}

export type ConnectionsSettingsOptions = {
  connections: Connections;
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
};

export async function handleConnectionsSettingsRequest(
  request: Request,
  options: ConnectionsSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const id = CONNECTION_ROUTE.exec(path)?.[1];
  if (path !== CONNECTIONS_SETTINGS_PATH && id === undefined) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Connection settings are only available on the local Paws origin" }, 403);
  const allowed = id === undefined ? ["GET"] : ["GET", "DELETE"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const admin = options.role === undefined || isWorkspaceAdmin(options.role);
  const shared: ConnectionOwner = { workspaceId: options.workspaceId, memberId: null };
  const personal: ConnectionOwner | null =
    options.userId === undefined
      ? null
      : { workspaceId: options.workspaceId, memberId: options.userId };
  const { connections } = options;
  try {
    if (id === undefined)
      return json({
        workspace: await connections.list(shared),
        personal: personal === null ? [] : await connections.list(personal),
      });
    const owner =
      personal !== null && (await connections.list(personal)).some((row) => row.id === id)
        ? personal
        : shared;
    const found = await connections.get(owner, id);
    if (request.method === "GET") return json(found);
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return json({ error: "CSRF token missing" }, 403);
    if (owner === shared && !admin)
      return json({ error: "Only workspace admins can disconnect shared connections." }, 403);
    return json(await connections.disconnect(owner, id, options.userId ?? null));
  } catch (error) {
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}
