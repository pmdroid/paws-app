import { pawsPaths, readSlackAgentGate } from "../config";
import {
  ConnectionError,
  ConnectionsDisabledError,
  openConnections,
  type ConnectionOwner,
  type Connections,
  type ConnectionView,
} from "../connections";
import type { Db } from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, sameToken } from "./handler";

export const CONNECTIONS_SETTINGS_PATH = "/api/settings/connections";

const CONNECTION_ROUTE = /^\/api\/settings\/connections\/([0-9A-Z]+)$/;

const opened = new WeakMap<Db, Map<string, Connections>>();

/** One Connections per store and home, so its secret cache outlives a single request. */
export function homeConnections(home: string, db: Db): Connections {
  const byHome = opened.get(db) ?? new Map<string, Connections>();
  opened.set(db, byHome);
  const existing = byHome.get(home);
  if (existing !== undefined) return existing;
  const connections = openConnections({
    db,
    secretsDir: pawsPaths(home).secretsDir,
    enabled: async () => (await readSlackAgentGate(home)).enabled,
  });
  byHome.set(home, connections);
  return connections;
}

const missing = (error: unknown): null => {
  if (
    error instanceof ConnectionError &&
    error.status === 404 &&
    !(error instanceof ConnectionsDisabledError)
  )
    return null;
  throw error;
};

export type ConnectionsSettingsOptions = {
  connections: Connections;
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  disconnected?: (view: ConnectionView) => void;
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
    const mine = personal === null ? null : await connections.get(personal, id).catch(missing);
    const owner = mine === null || personal === null ? shared : personal;
    const found = mine ?? (await connections.get(shared, id));
    if (request.method === "GET") return json(found);
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return json({ error: "CSRF token missing" }, 403);
    if (owner === shared && !admin)
      return json({ error: "Only workspace admins can disconnect shared connections." }, 403);
    const gone = await connections.disconnect(owner, id, options.userId ?? null);
    options.disconnected?.(gone);
    return json(gone);
  } catch (error) {
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}
