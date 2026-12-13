import { createHmac, randomUUID } from "node:crypto";

export const SENTRY_CONTROL_ORIGIN = "https://sentry.io";
export const SENTRY_REGIONS = ["https://us.sentry.io", "https://de.sentry.io"] as const;
export type SentryRegion = (typeof SENTRY_REGIONS)[number];

export type SentryApp = { clientId: string; clientSecret: string; slug: string };

export type SentryGrant = { token: string; refreshToken: string; expiresAt: number };

export type SentryRead = {
  region: string;
  organization: string;
  token: string;
  signal: AbortSignal;
};

export type SentryApi = {
  exchange(installationId: string, code: string, signal: AbortSignal): Promise<SentryGrant>;
  renew(installationId: string, signal: AbortSignal): Promise<SentryGrant>;
  listIssues(
    read: SentryRead & { project: string; query: string; limit: number },
  ): Promise<unknown>;
  getIssue(read: SentryRead & { issue: string }): Promise<unknown>;
};

export type SentryFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class SentryApiError extends Error {
  constructor(
    readonly status: number,
    message = `Sentry answered ${status}.`,
  ) {
    super(message);
    this.name = "SentryApiError";
  }
}

export const SENTRY_INSTALLATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SENTRY_ORGANIZATION = /^[a-z0-9][a-z0-9_-]{0,49}$/;
export const SENTRY_NUMERIC_ID = /^[1-9][0-9]{0,19}$/;
const MAX_BYTES = 1_048_576;
const API_PATH = "api/0";

export function sentryApp(env: Record<string, string | undefined>): SentryApp | null {
  const clientId = env.SENTRY_CLIENT_ID?.trim();
  const clientSecret = env.SENTRY_CLIENT_SECRET?.trim();
  const slug = env.SENTRY_APP_SLUG?.trim();
  if (!clientId || !clientSecret || !slug || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) return null;
  return { clientId, clientSecret, slug };
}

export function isSentryRegion(value: unknown): value is SentryRegion {
  return typeof value === "string" && (SENTRY_REGIONS as readonly string[]).includes(value);
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export function sentryRefreshJwt(app: SentryApp, now: number, id = randomUUID()): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const seconds = Math.floor(now / 1000);
  const claims = { iss: app.clientId, sub: app.clientId, iat: seconds, exp: seconds + 60, jti: id };
  const body = `${header}.${base64url(JSON.stringify(claims))}`;
  return `${body}.${base64url(createHmac("sha256", app.clientSecret).update(body).digest())}`;
}

async function bounded(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) throw new SentryApiError(502, "Sentry's answer is too large.");
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_BYTES)
    throw new SentryApiError(502, "Sentry's answer is too large.");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SentryApiError(502, "Sentry's answer is not JSON.");
  }
}

function grant(value: unknown): SentryGrant {
  const body = (value ?? {}) as Record<string, unknown>;
  const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
  if (
    typeof body.token !== "string" ||
    !body.token ||
    typeof body.refreshToken !== "string" ||
    !body.refreshToken ||
    !Number.isSafeInteger(expiresAt)
  )
    throw new SentryApiError(502, "Sentry returned no usable token.");
  return { token: body.token, refreshToken: body.refreshToken, expiresAt };
}

export function openSentryApi(options: {
  app: () => SentryApp | null;
  fetch?: SentryFetch;
  now?: () => number;
}): SentryApi {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const configured = (): SentryApp => {
    const app = options.app();
    if (app === null) throw new SentryApiError(409, "The Sentry app isn't configured.");
    return app;
  };

  async function call(url: string, init: RequestInit): Promise<unknown> {
    const response = await request(url, { ...init, redirect: "error" });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new SentryApiError(response.status);
    }
    return bounded(response);
  }

  function authorizations(installationId: string): string {
    if (!SENTRY_INSTALLATION_ID.test(installationId))
      throw new SentryApiError(400, "The installation ID is not valid.");
    return `${SENTRY_CONTROL_ORIGIN}/${API_PATH}/sentry-app-installations/${installationId}/authorizations/`;
  }

  function regional(read: SentryRead, path: string, query?: URLSearchParams): string {
    if (!isSentryRegion(read.region)) throw new SentryApiError(400, "Unknown Sentry region.");
    if (!SENTRY_ORGANIZATION.test(read.organization))
      throw new SentryApiError(400, "The organization is not valid.");
    const url = new URL(`/${API_PATH}/organizations/${read.organization}/${path}`, read.region);
    if (query) url.search = query.toString();
    return url.href;
  }

  const bearer = (read: SentryRead): RequestInit => ({
    method: "GET",
    headers: { authorization: `Bearer ${read.token}`, accept: "application/json" },
    signal: read.signal,
  });

  return {
    async exchange(installationId, code, signal) {
      const app = configured();
      return grant(
        await call(authorizations(installationId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            code,
            client_id: app.clientId,
            client_secret: app.clientSecret,
          }),
          signal,
        }),
      );
    },

    async renew(installationId, signal) {
      const app = configured();
      return grant(
        await call(authorizations(installationId), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${sentryRefreshJwt(app, now())}`,
          },
          body: JSON.stringify({ grant_type: "urn:sentry:params:oauth:grant-type:jwt-bearer" }),
          signal,
        }),
      );
    },

    async listIssues(read) {
      if (!SENTRY_NUMERIC_ID.test(read.project))
        return Promise.reject(new SentryApiError(400, "Name one project ID."));
      const query = new URLSearchParams({
        project: read.project,
        query: read.query,
        limit: String(read.limit),
      });
      return call(regional(read, "issues/", query), bearer(read));
    },

    async getIssue(read) {
      if (!SENTRY_NUMERIC_ID.test(read.issue))
        return Promise.reject(new SentryApiError(400, "Name one issue ID."));
      return call(regional(read, `issues/${read.issue}/`), bearer(read));
    },
  };
}

export type FakeSentryIssue = {
  id: string;
  projectId: string;
  organization: string;
  title: string;
  [extra: string]: unknown;
};

type FakeInstallation = {
  organization: string;
  code: string | null;
  tokens: Set<string>;
  refreshes: number;
};

export type FakeSentry = SentryApi & {
  calls: { method: keyof SentryApi; args: Record<string, unknown> }[];
  issues: FakeSentryIssue[];
  projects: Record<string, string>;
  install(input: { installationId: string; organization: string; code: string }): void;
  uninstall(installationId: string): void;
  serviceAccount(organization: string): string;
  hold(method: "renew"): () => void;
  failNext(method: keyof SentryApi, status: number): void;
  expiresIn: number;
  leak: boolean;
};

export function fakeSentryApi(options: { now?: () => number } = {}): FakeSentry {
  const now = options.now ?? Date.now;
  const installations = new Map<string, FakeInstallation>();
  const holds = new Map<string, Promise<void>>();
  const failures = new Map<string, number>();
  let serial = 0;

  function mint(installationId: string, installation: FakeInstallation): SentryGrant {
    serial++;
    const token = `sntrys-fake-${installationId.slice(0, 8)}-${serial}`;
    installation.tokens.clear();
    installation.tokens.add(token);
    return { token, refreshToken: `refresh-${serial}`, expiresAt: now() + fake.expiresIn };
  }

  function failure(method: keyof SentryApi) {
    const status = failures.get(method);
    if (status === undefined) return;
    failures.delete(method);
    throw new SentryApiError(status);
  }

  function organizationOf(token: string): string {
    for (const installation of installations.values())
      if (installation.tokens.has(token)) return installation.organization;
    throw new SentryApiError(401);
  }

  function shown(issue: FakeSentryIssue): Record<string, unknown> {
    const { projectId, organization: _organization, ...rest } = issue;
    return {
      shortId: `PROJ-${issue.id}`,
      culprit: "checkout.pay",
      level: "error",
      status: "unresolved",
      count: "12",
      userCount: 3,
      firstSeen: "2026-12-01T00:00:00Z",
      lastSeen: "2026-12-12T00:00:00Z",
      permalink: `https://${issue.organization}.sentry.io/issues/${issue.id}/`,
      metadata: { value: "card 4242 4242 4242 4242 declined" },
      ...rest,
      project: { id: projectId, slug: `project-${projectId}`, name: "Checkout" },
    };
  }

  const fake: FakeSentry = {
    calls: [],
    issues: [],
    projects: {},
    expiresIn: 8 * 3_600_000,
    leak: false,

    install({ installationId, organization, code }) {
      installations.set(installationId, { organization, code, tokens: new Set(), refreshes: 0 });
    },

    uninstall(installationId) {
      installations.delete(installationId);
    },

    serviceAccount(organization) {
      const token = `sntrys-service-${randomUUID()}`;
      installations.set(`service:${token}`, {
        organization,
        code: null,
        tokens: new Set([token]),
        refreshes: 0,
      });
      return token;
    },

    hold(method) {
      let release!: () => void;
      holds.set(method, new Promise<void>((resolve) => (release = resolve)));
      return () => {
        holds.delete(method);
        release();
      };
    },

    failNext(method, status) {
      failures.set(method, status);
    },

    async exchange(installationId, code, signal) {
      fake.calls.push({ method: "exchange", args: { installationId, code } });
      signal.throwIfAborted();
      failure("exchange");
      const installation = installations.get(installationId);
      if (!installation || installation.code === null || installation.code !== code)
        throw new SentryApiError(401);
      installation.code = null;
      return mint(installationId, installation);
    },

    async renew(installationId, signal) {
      fake.calls.push({ method: "renew", args: { installationId } });
      await holds.get("renew");
      signal.throwIfAborted();
      failure("renew");
      const installation = installations.get(installationId);
      if (!installation) throw new SentryApiError(401);
      installation.refreshes++;
      return mint(installationId, installation);
    },

    async listIssues(read) {
      const { signal: _signal, token: _token, ...args } = read;
      fake.calls.push({ method: "listIssues", args });
      failure("listIssues");
      const organization = organizationOf(read.token);
      if (organization !== read.organization) throw new SentryApiError(403);
      if (fake.projects[read.project] !== organization) throw new SentryApiError(400);
      return fake.issues
        .filter(
          (issue) =>
            issue.organization === organization && (fake.leak || issue.projectId === read.project),
        )
        .slice(0, read.limit)
        .map(shown);
    },

    async getIssue(read) {
      const { signal: _signal, token: _token, ...args } = read;
      fake.calls.push({ method: "getIssue", args });
      failure("getIssue");
      const organization = organizationOf(read.token);
      if (organization !== read.organization) throw new SentryApiError(403);
      const found = fake.issues.find(
        (issue) => issue.id === read.issue && issue.organization === organization,
      );
      if (!found) throw new SentryApiError(404);
      return shown(found);
    },
  };
  return fake;
}
