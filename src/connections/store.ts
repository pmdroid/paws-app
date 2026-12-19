import { ulid } from "../core";
import {
  CredentialUnusableError,
  clearCredentialRefreshSteps,
  openSecret,
  refreshCredential,
  sealSecret,
} from "../credentials";
import {
  auditWorkspaceAccessSteps,
  changeConnectionSteps,
  connectionMemberSteps,
  connectionSecretSteps,
  deleteConnectionSecretSteps,
  insertConnectionSteps,
  ownedConnectionSteps,
  ownedConnectionsSteps,
  putConnectionSecretSteps,
  type ConnectionChange,
  type ConnectionOwner,
  type ConnectionRow,
  type ConnectionState,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  INSTALLATION_ENDPOINTS,
  type InstallationSource,
  type InstalledApp,
  type InstalledApps,
} from "./installations";

export type { ConnectionOwner };
export type IdentityKind = "provider_key" | "app_installation" | "personal_grant";
export type FailureReason =
  | "unauthorized"
  | "unreachable"
  | "rate_limited"
  | "expired"
  | "refresh_failed"
  | "origin_changed"
  | "revoked";

export type ConnectionSecret = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
};

export type ConnectionView = {
  id: string;
  provider: string;
  identityKind: IdentityKind;
  owner: "workspace" | "member";
  externalInstallationId: string | null;
  endpoint: string;
  state: ConnectionState | "expired" | "unverified";
  health: "unknown" | "ok" | "failing";
  expiresAt: number | null;
  failure: string | null;
  revision: number;
};

export type ConnectionCredential =
  | { kind: "secret"; id: string; revision: number; origin: string; accessToken: string }
  | { kind: "reference"; id: string; revision: number; source: InstallationSource };

const FAILURES: Record<FailureReason, string> = {
  unauthorized: "The provider refused the credential. Reconnect it.",
  unreachable: "Paws could not reach the provider.",
  rate_limited: "The provider is limiting requests. Paws will try again later.",
  expired: "The credential expired. Refresh or reconnect it.",
  refresh_failed: "Paws could not refresh the credential. Reconnect it.",
  origin_changed: "The endpoint moved to another origin, so Paws discarded the credential.",
  revoked: "The credential was revoked. Reconnect it.",
};

const MISSING = "No such connection.";
const UNVERIFIED = "Paws could not verify this installation. Check it in Integrations.";
const REPLACED =
  "This installation was removed or replaced. Disconnect it and use the current installation.";
const CHANGED = "The connection changed. Reload and try again.";
const DUPLICATE = "A connection for this provider already exists. Rotate or disconnect it first.";
const TRIES = 5;

export class ConnectionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

export class ConnectionUnavailableError extends ConnectionError {
  constructor(readonly reason: FailureReason | "disconnected" | "needs_secret" | "unverified") {
    super(
      reason === "disconnected"
        ? "The connection was disconnected."
        : reason === "needs_secret"
          ? "The connection has no credential. Reconnect it."
          : reason === "unverified"
            ? UNVERIFIED
            : FAILURES[reason],
      409,
    );
    this.name = "ConnectionUnavailableError";
  }
}

export class ConnectionsDisabledError extends ConnectionError {
  constructor() {
    super("Connections are turned off in Experimental settings.", 404);
    this.name = "ConnectionsDisabledError";
  }
}

export type ConnectInput = {
  provider: string;
  identityKind: IdentityKind;
  endpoint: string;
  externalInstallationId?: string | null;
  secret: ConnectionSecret;
  actorId: string | null;
};

export type ReferenceInput = { source: InstallationSource; actorId: string | null };

export type InstallationView = InstalledApp & { connection: ConnectionView | null };

export type Connections = {
  list(owner: ConnectionOwner): Promise<ConnectionView[]>;
  get(owner: ConnectionOwner, id: string): Promise<ConnectionView>;
  connect(owner: ConnectionOwner, input: ConnectInput): Promise<ConnectionView>;
  reference(owner: ConnectionOwner, input: ReferenceInput): Promise<ConnectionView>;
  installations(owner: ConnectionOwner): Promise<InstallationView[]>;
  read(owner: ConnectionOwner, id: string, origin: string): Promise<ConnectionCredential>;
  rotate(
    owner: ConnectionOwner,
    id: string,
    expectedRevision: number,
    secret: ConnectionSecret,
    actorId: string | null,
  ): Promise<ConnectionView>;
  refresh(
    owner: ConnectionOwner,
    id: string,
    exchange: (secret: ConnectionSecret, signal: AbortSignal) => Promise<ConnectionSecret>,
  ): Promise<ConnectionCredential>;
  moveEndpoint(
    owner: ConnectionOwner,
    id: string,
    expectedRevision: number,
    endpoint: string,
    actorId: string | null,
  ): Promise<ConnectionView>;
  reportHealth(
    owner: ConnectionOwner,
    id: string,
    revision: number,
    result: "ok" | FailureReason,
  ): Promise<void>;
  disconnect(owner: ConnectionOwner, id: string, actorId: string | null): Promise<ConnectionView>;
  revoke(owner: ConnectionOwner, id: string, actorId: string | null): Promise<ConnectionView>;
};

export type ConnectionsOptions = {
  db: Db;
  secretsDir: string;
  enabled: () => Promise<boolean>;
  installed?: InstalledApps;
  now?: () => number;
};

type Held = ConnectionSecret & { revision: number; origin: string };

const PROVIDER = /^[a-z][a-z0-9-]{1,39}$/;
const INSTALLATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export function approvedOrigin(endpoint: string): string {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (url === null || url.protocol !== "https:")
    throw new ConnectionError("The endpoint must be an https URL.");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    throw new ConnectionError("The endpoint must not carry credentials, a query or a fragment.");
  return url.origin;
}

function sealContext(row: ConnectionRow, origin: string, revision: number): string {
  return `connection:${row.id}:${row.workspaceId}:${row.memberId ?? "-"}:${origin}:${revision}`;
}

function checkSecret(secret: ConnectionSecret): ConnectionSecret {
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0 && value.length <= 16_384;
  const expiry = secret.expiresAt;
  if (
    !text(secret.accessToken) ||
    (secret.refreshToken !== null && !text(secret.refreshToken)) ||
    (expiry !== null && !Number.isSafeInteger(expiry))
  )
    throw new ConnectionError("The credential is not valid.");
  return {
    accessToken: secret.accessToken,
    refreshToken: secret.refreshToken,
    expiresAt: expiry,
  };
}

function checkOwnerKind(owner: ConnectionOwner, kind: IdentityKind): void {
  if ((kind === "personal_grant") !== (owner.memberId !== null))
    throw new ConnectionError(
      kind === "personal_grant"
        ? "A personal grant belongs to one member."
        : "A shared connection belongs to the workspace, not a member.",
    );
}

function installationState(
  row: ConnectionRow,
  apps: readonly InstalledApp[] | null,
): { state: "revoked" | "unverified"; failure: string } | null {
  if (row.secretSource === "sealed" || row.state !== "active") return null;
  if (apps === null) return { state: "unverified", failure: UNVERIFIED };
  const app = apps.find(
    (entry) =>
      entry.source === row.secretSource &&
      entry.externalInstallationId === row.externalInstallationId,
  );
  if (app?.status === "active") return null;
  if (app === undefined || app.status === "revoked" || app.status === "missing")
    return { state: "revoked", failure: app?.detail ?? REPLACED };
  return { state: "unverified", failure: app.detail ?? UNVERIFIED };
}

export function connectionView(
  row: ConnectionRow,
  now: number,
  apps: readonly InstalledApp[] | null = null,
): ConnectionView {
  const installation = installationState(row, apps);
  const expired = row.state === "active" && row.expiresAt !== null && row.expiresAt <= now;
  const reason = expired ? "expired" : (row.failureReason as FailureReason | null);
  return {
    id: row.id,
    provider: row.provider,
    identityKind: row.identityKind as IdentityKind,
    owner: row.memberId === null ? "workspace" : "member",
    externalInstallationId: row.externalInstallationId,
    endpoint: row.endpoint,
    state: expired ? "expired" : (row.state as ConnectionState),
    health: row.health as ConnectionView["health"],
    expiresAt: row.expiresAt,
    failure: reason === null ? null : FAILURES[reason],
    revision: row.revision,
    ...(installation === null ? {} : { ...installation, health: "failing" }),
  };
}

export function openConnections(options: ConnectionsOptions): Connections {
  const { db, secretsDir } = options;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { revision: number; origin: string; secret: ConnectionSecret }>();

  const gate = async () => {
    if (!(await options.enabled())) throw new ConnectionsDisabledError();
  };

  const referenced = (row: ConnectionRow) =>
    row.secretSource !== "sealed" && row.state === "active";

  async function installedFor(
    workspaceId: string,
    rows: readonly ConnectionRow[],
  ): Promise<readonly InstalledApp[] | null> {
    if (!rows.some(referenced)) return [];
    return options.installed === undefined ? null : await options.installed(workspaceId);
  }

  async function viewOf(row: ConnectionRow): Promise<ConnectionView> {
    return connectionView(row, now(), await installedFor(row.workspaceId, [row]));
  }

  function* audit(
    q: Q,
    row: ConnectionRow,
    action: string,
    revision: number,
    actorId: string | null,
    at: number,
  ): Steps<void> {
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: row.workspaceId,
      userId: actorId,
      action: `connection.${action}`,
      subject: `${row.id} ${row.provider} revision ${revision}`,
      now: at,
    });
  }

  function* owned(q: Q, owner: ConnectionOwner, id: string): Steps<ConnectionRow> {
    const row = yield* ownedConnectionSteps(q, owner, id);
    if (row === null || row.secretSource === "slack") throw new ConnectionError(MISSING, 404);
    return row;
  }

  function* sealSteps(
    q: Q,
    row: ConnectionRow,
    origin: string,
    revision: number,
    secret: ConnectionSecret,
    at: number,
  ): Steps<void> {
    const ciphertext = sealSecret(
      secretsDir,
      sealContext(row, origin, revision),
      JSON.stringify(secret),
    );
    yield* putConnectionSecretSteps(q, { id: row.id, origin, ciphertext, revision, now: at });
  }

  function* heldSteps(q: Q, row: ConnectionRow): Steps<Held | null> {
    if (row.state !== "active" || row.secretSource !== "sealed") return null;
    const stored = yield* connectionSecretSteps(q, row.id);
    if (stored === null || stored.origin !== approvedOrigin(row.endpoint)) return null;
    const cached = cache.get(row.id);
    if (cached?.revision === row.revision && cached.origin === stored.origin)
      return { ...cached.secret, revision: row.revision, origin: stored.origin };
    const opened = JSON.parse(
      openSecret(secretsDir, sealContext(row, stored.origin, stored.revision), stored.ciphertext),
    ) as ConnectionSecret;
    cache.set(row.id, { revision: row.revision, origin: stored.origin, secret: opened });
    return { ...opened, revision: row.revision, origin: stored.origin };
  }

  async function change(
    owner: ConnectionOwner,
    id: string,
    action: string,
    actorId: string | null,
    plan: (row: ConnectionRow) => {
      change: ConnectionChange;
      from?: readonly ConnectionState[];
      secret?: { origin: string; value: ConnectionSecret } | "discard";
      expected?: number;
    } | null,
  ): Promise<ConnectionView> {
    await gate();
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const at = now();
      const done = await db.transaction(function* (q) {
        const row = yield* owned(q, owner, id);
        const step = plan(row);
        if (step === null) return row;
        const revision = yield* changeConnectionSteps(
          q,
          owner,
          id,
          step.expected ?? row.revision,
          step.change,
          at,
          step.from,
        );
        if (revision === null) {
          if (step.expected !== undefined) throw new ConnectionError(CHANGED, 409);
          return null;
        }
        if (step.secret === "discard") {
          yield* deleteConnectionSecretSteps(q, id);
          yield* clearCredentialRefreshSteps(q, `connection:${id}`);
        } else if (step.secret !== undefined)
          yield* sealSteps(q, row, step.secret.origin, revision, step.secret.value, at);
        yield* audit(q, row, action, revision, actorId, at);
        return yield* owned(q, owner, id);
      });
      cache.delete(id);
      if (done !== null) return viewOf(done);
    }
    throw new ConnectionError(CHANGED, 409);
  }

  const ended = (row: ConnectionRow): ConnectionUnavailableError | null =>
    row.state === "disconnected" || row.state === "revoked" || row.state === "needs_secret"
      ? new ConnectionUnavailableError(row.state)
      : null;

  return {
    async list(owner) {
      await gate();
      const rows = (await db.run((q) => ownedConnectionsSteps(q, owner))).filter(
        (row) => row.secretSource !== "slack",
      );
      const apps = await installedFor(owner.workspaceId, rows);
      const at = now();
      return rows.map((row) => connectionView(row, at, apps));
    },

    async get(owner, id) {
      await gate();
      return viewOf(await db.run((q) => owned(q, owner, id)));
    },

    async installations(owner) {
      await gate();
      if (owner.memberId !== null) return [];
      const rows = (await db.run((q) => ownedConnectionsSteps(q, owner))).filter(referenced);
      const apps =
        options.installed === undefined ? [] : await options.installed(owner.workspaceId);
      const at = now();
      return apps.map((app) => {
        const row = rows.find(
          (entry) =>
            entry.secretSource === app.source &&
            entry.externalInstallationId === app.externalInstallationId,
        );
        return { ...app, connection: row === undefined ? null : connectionView(row, at, apps) };
      });
    },

    async connect(owner, input) {
      await gate();
      checkOwnerKind(owner, input.identityKind);
      if (!PROVIDER.test(input.provider))
        throw new ConnectionError("The provider must be 2 to 40 lowercase letters or digits.");
      const installation = input.externalInstallationId ?? null;
      if (installation !== null && !INSTALLATION_ID.test(installation))
        throw new ConnectionError("The installation ID is not valid.");
      const origin = approvedOrigin(input.endpoint);
      const secret = checkSecret(input.secret);
      const at = now();
      const id = ulid(at);
      const row = await db.transaction(function* (q) {
        if (
          owner.memberId !== null &&
          !(yield* connectionMemberSteps(q, owner.workspaceId, owner.memberId))
        )
          throw new ConnectionError(MISSING, 404);
        const inserted = yield* insertConnectionSteps(q, {
          id,
          workspaceId: owner.workspaceId,
          memberId: owner.memberId,
          provider: input.provider,
          identityKind: input.identityKind,
          externalInstallationId: installation,
          endpoint: input.endpoint,
          secretSource: "sealed",
          state: "active",
          expiresAt: secret.expiresAt,
          createdAt: at,
          updatedAt: at,
        });
        if (!inserted) throw new ConnectionError(DUPLICATE, 409);
        const stored = yield* owned(q, owner, id);
        yield* sealSteps(q, stored, origin, stored.revision, secret, at);
        yield* audit(q, stored, "connect", stored.revision, input.actorId, at);
        return stored;
      });
      return connectionView(row, now());
    },

    async reference(owner, input) {
      await gate();
      checkOwnerKind(owner, "app_installation");
      if (!Object.hasOwn(INSTALLATION_ENDPOINTS, input.source))
        throw new ConnectionError("Paws has no such installation.");
      const apps =
        options.installed === undefined ? [] : await options.installed(owner.workspaceId);
      const app = apps.find((entry) => entry.source === input.source);
      if (app === undefined || app.status !== "active" || app.externalInstallationId === null)
        throw new ConnectionError(app?.detail ?? UNVERIFIED, 409);
      const installation = app.externalInstallationId;
      if (!INSTALLATION_ID.test(installation))
        throw new ConnectionError("The installation ID is not valid.");
      const endpoint = INSTALLATION_ENDPOINTS[input.source];
      const at = now();
      const id = ulid(at);
      const row = await db.transaction(function* (q) {
        const existing = (yield* ownedConnectionsSteps(q, owner)).find(
          (entry) =>
            entry.secretSource === input.source &&
            entry.identityKind === "app_installation" &&
            entry.externalInstallationId === installation &&
            (entry.state === "active" || entry.state === "needs_secret"),
        );
        if (existing !== undefined) return existing;
        const inserted = yield* insertConnectionSteps(q, {
          id,
          workspaceId: owner.workspaceId,
          memberId: null,
          provider: input.source,
          identityKind: "app_installation",
          externalInstallationId: installation,
          endpoint,
          secretSource: input.source,
          state: "active",
          createdAt: at,
          updatedAt: at,
        });
        if (!inserted) throw new ConnectionError(DUPLICATE, 409);
        const stored = yield* owned(q, owner, id);
        yield* audit(q, stored, "reference", stored.revision, input.actorId, at);
        return stored;
      });
      return connectionView(row, now(), apps);
    },

    async read(owner, id, origin) {
      await gate();
      const at = now();
      const current = await db.run((q) => owned(q, owner, id));
      const apps = await installedFor(owner.workspaceId, [current]);
      return db.run(function* (q) {
        const row = yield* owned(q, owner, id);
        const installation = installationState(row, apps);
        if (installation !== null)
          throw new ConnectionUnavailableError(
            installation.state === "revoked" ? "revoked" : "unverified",
          );
        const stopped = ended(row);
        if (stopped !== null) throw stopped;
        if (approvedOrigin(row.endpoint) !== origin)
          throw new ConnectionError("The credential is bound to another origin.", 409);
        if (row.expiresAt !== null && row.expiresAt <= at)
          throw new ConnectionUnavailableError("expired");
        if (row.secretSource !== "sealed")
          return {
            kind: "reference" as const,
            id,
            revision: row.revision,
            source: row.secretSource as InstallationSource,
          };
        const held = yield* heldSteps(q, row);
        if (held === null) throw new ConnectionUnavailableError("needs_secret");
        return {
          kind: "secret" as const,
          id,
          revision: row.revision,
          origin: held.origin,
          accessToken: held.accessToken,
        };
      });
    },

    rotate(owner, id, expectedRevision, secret, actorId) {
      const value = checkSecret(secret);
      return change(owner, id, "rotate", actorId, (row) => {
        if (row.secretSource !== "sealed")
          throw new ConnectionError("Paws holds no secret for this installation.");
        return {
          expected: expectedRevision,
          from: ["active", "needs_secret"],
          change: {
            state: "active",
            health: "unknown",
            failureReason: null,
            expiresAt: value.expiresAt,
          },
          secret: { origin: approvedOrigin(row.endpoint), value },
        };
      });
    },

    async refresh(owner, id, exchange) {
      await gate();
      const read = (q: Q) =>
        (function* () {
          const row = yield* ownedConnectionSteps(q, owner, id);
          return row === null ? null : yield* heldSteps(q, row);
        })();
      let held: Held;
      try {
        held = await refreshCredential<Held>({
          db,
          identity: `connection:${id}`,
          read,
          write: (q, next) =>
            (function* () {
              const at = now();
              const row = yield* owned(q, owner, id);
              const revision = yield* changeConnectionSteps(
                q,
                owner,
                id,
                next.revision,
                { health: "ok", failureReason: null, expiresAt: next.expiresAt },
                at,
                ["active"],
              );
              if (revision === null || approvedOrigin(row.endpoint) !== next.origin)
                throw new CredentialUnusableError(CHANGED);
              const value = {
                accessToken: next.accessToken,
                refreshToken: next.refreshToken,
                expiresAt: next.expiresAt,
              };
              yield* sealSteps(q, row, next.origin, revision, value, at);
              yield* audit(q, row, "refresh", revision, null, at);
              next.revision = revision;
            })(),
          refresh: async (current, signal) => {
            await gate();
            const next = checkSecret(
              await exchange(
                {
                  accessToken: current.accessToken,
                  refreshToken: current.refreshToken,
                  expiresAt: current.expiresAt,
                },
                signal,
              ),
            );
            return { ...next, revision: current.revision, origin: current.origin };
          },
        });
      } catch (error) {
        cache.delete(id);
        if (error instanceof ConnectionError) throw error;
        await gate();
        const gone = error instanceof CredentialUnusableError;
        if (!gone) await markFailing(owner, id, "refresh_failed");
        const row = await db.run((q) => ownedConnectionSteps(q, owner, id));
        if (row === null) throw new ConnectionError(MISSING, 404);
        throw ended(row) ?? new ConnectionUnavailableError("refresh_failed");
      }
      cache.delete(id);
      return {
        kind: "secret",
        id,
        revision: held.revision,
        origin: held.origin,
        accessToken: held.accessToken,
      };
    },

    moveEndpoint(owner, id, expectedRevision, endpoint, actorId) {
      const origin = approvedOrigin(endpoint);
      return change(owner, id, "endpoint", actorId, (row) => {
        const moved = approvedOrigin(row.endpoint) !== origin;
        if (!moved || row.secretSource !== "sealed")
          return { expected: expectedRevision, change: { endpoint } };
        return {
          expected: expectedRevision,
          change: {
            endpoint,
            state: "needs_secret",
            health: "failing",
            failureReason: "origin_changed",
            expiresAt: null,
          },
          secret: "discard",
        };
      });
    },

    async reportHealth(owner, id, revision, result) {
      await gate();
      if (result !== "ok") return markFailing(owner, id, result, revision);
      await db.run((q) =>
        changeConnectionSteps(
          q,
          owner,
          id,
          revision,
          { health: "ok", failureReason: null },
          now(),
          ["active"],
          false,
        ),
      );
    },

    disconnect(owner, id, actorId) {
      return change(owner, id, "disconnect", actorId, (row) =>
        row.state === "disconnected" || row.state === "revoked"
          ? null
          : {
              change: {
                state: "disconnected",
                health: "unknown",
                failureReason: null,
                expiresAt: null,
              },
              secret: "discard",
            },
      );
    },

    revoke(owner, id, actorId) {
      return change(owner, id, "revoke", actorId, (row) =>
        row.state === "revoked"
          ? null
          : {
              from: ["active", "needs_secret", "disconnected"],
              change: {
                state: "revoked",
                health: "failing",
                failureReason: "revoked",
                expiresAt: null,
              },
              secret: "discard",
            },
      );
    },
  };

  async function markFailing(
    owner: ConnectionOwner,
    id: string,
    reason: FailureReason,
    revision?: number,
  ): Promise<void> {
    await db.run(function* (q) {
      const row = yield* ownedConnectionSteps(q, owner, id);
      if (row === null) return;
      yield* changeConnectionSteps(
        q,
        owner,
        id,
        revision ?? row.revision,
        { health: "failing", failureReason: reason },
        now(),
        ["active"],
        false,
      );
    });
  }
}
