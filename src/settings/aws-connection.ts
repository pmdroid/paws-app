import {
  AWS_ROLE_TEMPLATE,
  AwsAccessError,
  AwsConnectionError,
  checkConfig,
  newExternalId,
  openAwsSessions,
  sdkAwsApi,
  type AwsSessions,
} from "../aws-connection";
import {
  ConnectionError,
  type ConnectionOwner,
  type Connections,
  type ConnectionView,
} from "../connections";
import { deleteSettingSteps, readSettingSteps, updateSettingSteps, type Db } from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { connectionsRouteClosed } from "./experimental";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const AWS_SETTINGS_PATH = "/api/settings/aws";
const SETUP_PATH = "/api/settings/aws/setup";
const CONNECTION_ROUTE = /^\/api\/settings\/aws\/([0-9A-Z]{26})$/;
export const AWS_PROVIDER = "aws";
const FIELDS = new Set(["roleArn", "accountId", "region", "logGroups", "namespaces"]);

const setupKey = (workspaceId: string) => `aws.setup:${workspaceId}`;
const bindingKey = (connectionId: string) => `aws.binding:${connectionId}`;

type Binding = {
  roleArn: string;
  accountId: string;
  region: string;
  logGroups: string[];
  namespaces: string[];
  verifiedAt: number;
};

const opened = new WeakMap<Db, AwsSessions>();

export function homeAwsSessions(db: Db): AwsSessions {
  const existing = opened.get(db);
  if (existing !== undefined) return existing;
  const sessions = openAwsSessions({ api: sdkAwsApi() });
  opened.set(db, sessions);
  return sessions;
}

export async function readAwsRole(db: Db, connectionId: string) {
  const stored = await db.run((q) => readSettingSteps(q, bindingKey(connectionId)));
  return stored === null ? null : (JSON.parse(stored) as Binding);
}

export function forgetAwsSession(db: Db, view: ConnectionView): void {
  if (view.provider === AWS_PROVIDER) homeAwsSessions(db).forget(view.id);
}

export type AwsSettingsOptions = {
  home: string;
  db: Db;
  connections: Connections;
  sessions: AwsSessions;
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  now?: () => number;
};

export async function handleAwsSettingsRequest(
  request: Request,
  options: AwsSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const id = CONNECTION_ROUTE.exec(path)?.[1];
  const allowed =
    path === AWS_SETTINGS_PATH
      ? ["GET", "POST"]
      : path === SETUP_PATH
        ? ["POST"]
        : id !== undefined
          ? ["DELETE"]
          : null;
  if (allowed === null) return null;
  const closed = await connectionsRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "AWS settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can connect AWS." }, 403);
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (request.method !== "GET" && !sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const { db, connections, sessions, workspaceId } = options;
  const now = options.now ?? Date.now;
  const owner: ConnectionOwner = { workspaceId, memberId: null };
  const actor = options.userId ?? null;
  const pending = () => db.run((q) => readSettingSteps(q, setupKey(workspaceId)));

  async function views() {
    const shown = [];
    for (const view of await connections.list(owner)) {
      if (view.provider !== AWS_PROVIDER) continue;
      const stored = await db.run((q) => readSettingSteps(q, bindingKey(view.id)));
      shown.push({ ...view, binding: stored === null ? null : (JSON.parse(stored) as Binding) });
    }
    return shown;
  }

  try {
    if (request.method === "GET")
      return json({ externalId: await pending(), connections: await views() });

    if (path === SETUP_PATH) {
      const externalId = await db.transaction(function* (q) {
        let issued = "";
        yield* updateSettingSteps(q, setupKey(workspaceId), (stored) => {
          issued = stored ?? newExternalId();
          return issued;
        });
        return issued;
      });
      return json({ externalId, template: AWS_ROLE_TEMPLATE });
    }

    if (id !== undefined) {
      const view = await connections.get(owner, id);
      if (view.provider !== AWS_PROVIDER) return json({ error: "No such AWS connection." }, 404);
      const gone = await connections.disconnect(owner, id, actor);
      await db.run((q) => deleteSettingSteps(q, bindingKey(id)));
      sessions.forget(id);
      return json(gone);
    }

    const externalId = await pending();
    if (externalId === null)
      return json({ error: "Start AWS setup first to get an external ID." }, 409);
    const body: unknown = await readJson(request).catch(() => null);
    if (!isRecord(body) || !Object.keys(body).every((name) => FIELDS.has(name)))
      return json({ error: "Send roleArn, accountId, region, logGroups and namespaces." }, 400);
    const config = checkConfig({ ...body, externalId });
    const taken = (await views()).some(
      (view) =>
        view.externalInstallationId === config.accountId &&
        (view.state === "active" || view.state === "needs_secret"),
    );
    if (taken)
      return json({ error: "This AWS account is already connected. Disconnect it first." }, 409);
    const provisional = `setup-${workspaceId}`;
    try {
      await sessions.use({ workspaceId, connectionId: provisional, revision: 0 }, config, () =>
        Promise.resolve(),
      );
    } finally {
      sessions.forget(provisional);
    }
    const view = await connections.connect(owner, {
      provider: AWS_PROVIDER,
      identityKind: "provider_key",
      endpoint: `https://sts.${config.region}.amazonaws.com`,
      externalInstallationId: config.accountId,
      secret: { accessToken: externalId, refreshToken: null, expiresAt: null },
      actorId: actor,
    });
    const { roleArn, accountId, region, logGroups, namespaces } = config;
    const binding: Binding = {
      roleArn,
      accountId,
      region,
      logGroups,
      namespaces,
      verifiedAt: now(),
    };
    await db.transaction(function* (q) {
      yield* updateSettingSteps(q, bindingKey(view.id), () => JSON.stringify(binding));
      yield* deleteSettingSteps(q, setupKey(workspaceId));
    });
    return json({ ...view, binding }, 201);
  } catch (error) {
    if (error instanceof AwsAccessError) return json({ error: error.message }, 422);
    if (error instanceof AwsConnectionError) return json({ error: error.message }, 400);
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}
