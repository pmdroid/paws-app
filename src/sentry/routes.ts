import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ConnectionError,
  approvedOrigin,
  type ConnectionOwner,
  type Connections,
  type ConnectionView,
} from "../connections";
import { dashboardUrl } from "../dashboard-links";
import {
  auditWorkspaceAccessSteps,
  claimGithubOAuthSteps,
  completeGithubOAuthSteps,
  failGithubOAuthSteps,
  githubOAuthStateExistsSteps,
  insertGithubOAuthSteps,
  installationConnectionsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
} from "../db";
import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import {
  isWorkspaceAdmin,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  workspaceSecret,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../workspace";
import {
  SENTRY_CONTROL_ORIGIN,
  SENTRY_INSTALLATION_ID,
  SENTRY_ORGANIZATION,
  type SentryApi,
  type SentryApp,
} from "./api";
import {
  SENTRY_PROVIDER,
  forgetSentryBindingSteps,
  saveSentryBindingSteps,
  sentryBindingSteps,
  sentryScope,
  validateSentryScope,
  type SentryScope,
  type SentryService,
} from "./service";

export const SENTRY_STATUS_PATH = "/api/workspaces/sentry";
export const SENTRY_INSTALL_PATH = "/api/workspaces/sentry/install";
export const SENTRY_SERVICE_ACCOUNT_PATH = "/api/workspaces/sentry/service-account";
export const SENTRY_CALLBACK_PATH = "/oauth/sentry/callback";
export const SENTRY_WEBHOOK_PATH = "/webhooks/sentry";
const PROJECTS = /^\/api\/workspaces\/sentry\/([0-9A-Z]{26})\/projects$/;
const SERVICE_TOKEN = /^[A-Za-z0-9_.=+/-]{20,512}$/;
const STATE_TTL_MS = 10 * 60_000;
const BODY_LIMIT = 16_384;
const readBody = createBodyReader({ slots: 8 });

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });
const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });

type Intent = SentryScope & { kind: "sentry" };

async function readJson(request: Request, keys: readonly string[]) {
  const text = await request.text().catch(() => null);
  if (text === null || text.length > BODY_LIMIT) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!Object.keys(value).every((key) => keys.includes(key))) return null;
  return value as Record<string, unknown>;
}

function viewOf(view: ConnectionView, binding: SentryScope | null) {
  return {
    id: view.id,
    identityKind: view.identityKind,
    installationId: view.externalInstallationId,
    state: view.state,
    health: view.health,
    failure: view.failure,
    expiresAt: view.expiresAt,
    revision: view.revision,
    region: binding?.region ?? null,
    organization: binding?.organization ?? null,
    projects: binding?.projects ?? [],
    ready: view.state === "active" && binding !== null,
  };
}

export type SentryRoutesOptions = {
  db: Db;
  connections: Connections;
  service: SentryService;
  api: SentryApi;
  app: () => SentryApp | null;
  enabled: () => Promise<boolean>;
  origin: string;
  now?: () => number;
};

export function createSentryRoutes(options: SentryRoutesOptions) {
  const { db, connections, service, api } = options;
  const now = options.now ?? Date.now;
  const origin = new URL(options.origin).origin;
  const back = (code: string) =>
    redirect(`${dashboardUrl(origin, "/workspace/integrations")}?sentry=${code}`);

  const audit = (q: Q, principal: WorkspacePrincipal, action: string, subject = "sentry") =>
    auditWorkspaceAccessSteps(q, { ...principal, action, subject, now: now() });

  async function admin(principal: WorkspacePrincipal) {
    const member = await db.run((q) =>
      workspaceMemberSteps(q, principal.workspaceId, principal.userId),
    );
    return workspaceMemberUsable(member) && isWorkspaceAdmin(member.role);
  }

  async function sentryViews(owner: ConnectionOwner) {
    return (await connections.list(owner)).filter((view) => view.provider === SENTRY_PROVIDER);
  }

  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const projects = PROJECTS.exec(path)?.[1];
    if (path === SENTRY_WEBHOOK_PATH) return webhook(request);
    if (
      ![
        SENTRY_STATUS_PATH,
        SENTRY_INSTALL_PATH,
        SENTRY_SERVICE_ACCOUNT_PATH,
        SENTRY_CALLBACK_PATH,
      ].includes(path) &&
      projects === undefined
    )
      return null;
    const access = await db.run((q) => requestWorkspaceSessionSteps(q, request, now()));
    const principal = access?.principal;
    if (!principal)
      return path === SENTRY_CALLBACK_PATH
        ? back("forbidden")
        : json({ error: "Sign in to Paws." }, 401);
    if (!(await options.enabled())) return json({ error: "Not found" }, 404);
    if (path === SENTRY_CALLBACK_PATH) return callback(url, principal, access.session.tokenHash);
    const unsafe = request.method !== "GET";
    if (
      !(await admin(principal)) ||
      (unsafe &&
        (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session)))
    ) {
      await db.run((q) => audit(q, principal, "access.denied", path));
      return json({ error: "Only a workspace admin can connect Sentry." }, 403);
    }
    try {
      if (path === SENTRY_STATUS_PATH && request.method === "GET") return await status(principal);
      if (path === SENTRY_INSTALL_PATH && request.method === "POST")
        return await install(principal, access.session.tokenHash, request);
      if (path === SENTRY_SERVICE_ACCOUNT_PATH && request.method === "POST")
        return await serviceAccount(principal, request);
      if (projects !== undefined && request.method === "PUT")
        return await changeProjects(principal, projects, request);
    } catch (error) {
      if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
      throw error;
    }
    return json({ error: "Method not allowed." }, 405);
  };

  async function status(principal: WorkspacePrincipal) {
    const owner = { workspaceId: principal.workspaceId, memberId: null };
    const views = await sentryViews(owner);
    const shown = [];
    for (const view of views) {
      const binding = await db.run((q) => sentryBindingSteps(q, view.id));
      shown.push(viewOf(view, binding));
    }
    return json({
      configured: options.app() !== null,
      callbackUrl: origin + SENTRY_CALLBACK_PATH,
      webhookUrl: origin + SENTRY_WEBHOOK_PATH,
      connections: shown,
    });
  }

  async function install(principal: WorkspacePrincipal, sessionHash: string, request: Request) {
    const app = options.app();
    if (app === null) return json({ error: "Set the Sentry app credentials on the server." }, 409);
    const scope = sentryScope(await readJson(request, ["region", "organization", "projects"]));
    if (scope === null)
      return json({ error: "Name a Sentry region, organization and 1 to 20 project IDs." }, 400);
    const owner = { workspaceId: principal.workspaceId, memberId: null };
    const live = (await sentryViews(owner)).some(
      (view) =>
        view.identityKind === "app_installation" &&
        (view.state === "active" || view.state === "expired" || view.state === "needs_secret"),
    );
    if (live) return json({ error: "Sentry is already installed here. Disconnect it first." }, 409);
    const state = workspaceSecret();
    const intent: Intent = { kind: "sentry", ...scope };
    await db.transaction(function* (q) {
      yield* insertGithubOAuthSteps(q, {
        stateHash: workspaceTokenHash(state),
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        sessionHash,
        secretId: "sentry",
        expectedGeneration: 0,
        intent: JSON.stringify(intent),
        expiresAt: now() + STATE_TTL_MS,
      });
      yield* audit(q, principal, "sentry.started", `sentry:${scope.organization}`);
    });
    const query = new URLSearchParams({ state });
    return json({
      url: `${SENTRY_CONTROL_ORIGIN}/sentry-apps/${app.slug}/external-install/?${query}`,
    });
  }

  async function callback(url: URL, principal: WorkspacePrincipal, sessionHash: string) {
    const state = url.searchParams.get("state") ?? "";
    const hash = workspaceTokenHash(state);
    const claimed = await db.run(function* (q) {
      if (state.length > 128 || !(yield* githubOAuthStateExistsSteps(q, hash, "sentry"))) return;
      return yield* claimGithubOAuthSteps(q, hash, { ...principal, sessionHash }, now());
    });
    if (!claimed) return back("expired");
    const fail = async (code: string) => {
      await db.transaction(function* (q) {
        yield* failGithubOAuthSteps(q, claimed.state_hash, true);
        yield* audit(q, principal, `sentry.${code}`);
      });
      return back(code);
    };
    if (!(await admin(principal))) return fail("forbidden");
    const intent = sentryScope(JSON.parse(claimed.intent));
    if (intent === null) return fail("failed");
    const organization = url.searchParams.get("orgSlug") ?? "";
    const installation = url.searchParams.get("installationId") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (!SENTRY_ORGANIZATION.test(organization) || organization !== intent.organization)
      return fail("wrong_org");
    if (!SENTRY_INSTALLATION_ID.test(installation) || !/^[A-Za-z0-9_-]{1,200}$/.test(code))
      return fail("failed");
    const taken = await db.run((q) =>
      installationConnectionsSteps(q, SENTRY_PROVIDER, installation),
    );
    if (taken.length) return fail("taken");
    const signal = AbortSignal.timeout(30_000);
    let grant;
    try {
      grant = await api.exchange(installation, code, signal);
    } catch (error) {
      journalCaught(error, "sentry.exchange", null);
      return fail("failed");
    }
    const checked = await validateSentryScope(api, intent, grant.token, signal);
    if (!checked.ok) return fail(`validation_${checked.reason}`);
    const owner = { workspaceId: principal.workspaceId, memberId: null };
    let view: ConnectionView;
    try {
      view = await connections.connect(owner, {
        provider: SENTRY_PROVIDER,
        identityKind: "app_installation",
        endpoint: intent.region,
        externalInstallationId: installation,
        secret: {
          accessToken: grant.token,
          refreshToken: grant.refreshToken,
          expiresAt: grant.expiresAt,
        },
        actorId: principal.userId,
      });
    } catch (error) {
      if (error instanceof ConnectionError) return fail("conflict");
      throw error;
    }
    await db.transaction(function* (q) {
      yield* saveSentryBindingSteps(q, view.id, { ...intent, validatedAt: now() });
      yield* completeGithubOAuthSteps(q, claimed.state_hash);
      yield* audit(q, principal, "sentry.connected", `sentry:${organization}:${installation}`);
    });
    return back("connected");
  }

  async function serviceAccount(principal: WorkspacePrincipal, request: Request) {
    const input = await readJson(request, ["region", "organization", "projects", "token"]);
    const scope = sentryScope(input && { ...input, token: undefined });
    const token = input?.token;
    if (scope === null || typeof token !== "string" || !SERVICE_TOKEN.test(token))
      return json(
        { error: "Name a Sentry region, organization, 1 to 20 project IDs and a token." },
        400,
      );
    const checked = await validateSentryScope(api, scope, token, AbortSignal.timeout(30_000));
    if (!checked.ok) return json({ error: VALIDATION[checked.reason], code: checked.reason }, 422);
    const owner = { workspaceId: principal.workspaceId, memberId: null };
    const view = await connections.connect(owner, {
      provider: SENTRY_PROVIDER,
      identityKind: "provider_key",
      endpoint: scope.region,
      secret: { accessToken: token, refreshToken: null, expiresAt: null },
      actorId: principal.userId,
    });
    const binding = { ...scope, validatedAt: now() };
    await db.transaction(function* (q) {
      yield* saveSentryBindingSteps(q, view.id, binding);
      yield* audit(q, principal, "sentry.service_account", `sentry:${scope.organization}`);
    });
    return json(viewOf(view, binding), 201);
  }

  async function changeProjects(principal: WorkspacePrincipal, id: string, request: Request) {
    const owner = { workspaceId: principal.workspaceId, memberId: null };
    const view = await connections.get(owner, id);
    const current = await db.run((q) => sentryBindingSteps(q, id));
    if (view.provider !== SENTRY_PROVIDER || current === null)
      return json({ error: "No such Sentry connection." }, 404);
    const input = await readJson(request, ["projects"]);
    const scope = sentryScope(input && { ...current, projects: input.projects });
    if (scope === null) return json({ error: "Name 1 to 20 project IDs." }, 400);
    if (approvedOrigin(view.endpoint) !== scope.region)
      return json({ error: "The connection moved. Reconnect Sentry." }, 409);
    const credential = await service.credential(owner, view);
    if (credential.kind !== "secret") return json({ error: "No such Sentry connection." }, 404);
    const checked = await validateSentryScope(
      api,
      scope,
      credential.accessToken,
      AbortSignal.timeout(30_000),
    );
    if (!checked.ok) return json({ error: VALIDATION[checked.reason], code: checked.reason }, 422);
    const binding = { ...scope, validatedAt: now() };
    await db.transaction(function* (q) {
      yield* saveSentryBindingSteps(q, id, binding);
      yield* audit(q, principal, "sentry.projects", `sentry:${scope.organization}`);
    });
    return json(viewOf(await connections.get(owner, id), binding));
  }

  async function webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const app = options.app();
    const raw = await readBody(request, 262_144);
    if (raw instanceof Response) return raw;
    const signature = request.headers.get("sentry-hook-signature") ?? "";
    if (app === null || !validSignature(app.clientSecret, raw, signature))
      return json({ error: "Invalid signature." }, 401);
    if (!(await options.enabled())) return json({ error: "Not found" }, 404);
    if (request.headers.get("sentry-hook-resource") !== "installation")
      return json({ ok: true, ignored: true });
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      return json({ error: "Invalid body." }, 400);
    }
    if (payload.action !== "deleted") return json({ ok: true, ignored: true });
    const uuid = (payload.installation as Record<string, unknown> | undefined)?.uuid;
    if (typeof uuid !== "string" || !SENTRY_INSTALLATION_ID.test(uuid))
      return json({ error: "Invalid installation." }, 400);
    const rows = await db.run((q) => installationConnectionsSteps(q, SENTRY_PROVIDER, uuid));
    for (const row of rows) {
      const owner = { workspaceId: row.workspaceId, memberId: null };
      await connections.revoke(owner, row.id, null);
      await db.transaction(function* (q) {
        yield* forgetSentryBindingSteps(q, row.id);
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: row.workspaceId,
          userId: null,
          action: "sentry.uninstalled",
          subject: `sentry:${uuid}`,
          now: now(),
        });
      });
    }
    return json({ ok: true, revoked: rows.length });
  }
}

const VALIDATION: Record<string, string> = {
  unauthorized: "Sentry refused the token for this organization.",
  wrong_project: "Sentry didn't confirm every project in this organization.",
  unreachable: "Paws could not reach Sentry.",
  invalid: "Sentry answered in an unexpected shape.",
};

export function sentrySignature(secret: string, body: Buffer | string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

function validSignature(secret: string, body: Buffer, signature: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(sentrySignature(secret, body), "hex");
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
