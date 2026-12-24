import { dashboardUrl } from "../dashboard-links";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { createHash, randomBytes } from "node:crypto";
import {
  activeMemberOfWorkspaceByEmailSteps,
  beginIssueSourceConnectSteps,
  completeIssueSourceConnectSteps,
  disconnectIssueSourceSteps,
  ensureIssueSourceInstallSteps,
  issueSourceInstallByConnectStateSteps,
  issueSourceInstallSteps,
  issueSourceInstallsSteps,
  linkedIdentityMemberSteps,
  linkIdentitySteps,
  getWorkspaceSteps,
  memberSourceLinksSteps,
  unlinkMemberSourceSteps,
  takeIdentityStateSteps,
  deleteIssueSourceValueSteps,
  setIssueSourceValueSteps,
  revokeIssueSourceInstallSteps,
  setIssueSourceConfigSteps,
  type Db,
  type IssueSourceInstallRecord,
} from "../db";
import { ISSUE_WEBHOOK_PREFIX, type IssueIntake } from "../issue-intake";
import { journal, journalCaught } from "../journal";
import type {
  IssueProvider,
  IssueProviderActor,
  IssueSource,
  IssueSourceAccount,
  IssueSourceConnected,
  IssueSourceContext,
  JsonValue,
  ResolvedIssueActor,
} from "../plugins";
import type { createSessionMirror } from "../session-mirror";
import { installIdentities, installState, type IssueSourceSecrets } from "./state";

/** A browser has this long to come back from the source after a connect starts. */
export const CONNECT_STATE_TTL_MS = 10 * 60_000;

/** The name core keeps an install's catch-up position under, in the install's storage area. */
export const POLL_CURSOR = "poll";

const SOURCE_NAME = /^[a-z][a-z0-9-]*$/;

export type IssueSourcesOptions = {
  db: Db;
  sources: readonly IssueSource[];
  /** Connected installs get their webhook address and catch-up poll here. */
  intake: Pick<IssueIntake, "register" | "unregister">;
  /** Connected installs that show Paws sessions get their events here. */
  mirror: Pick<ReturnType<typeof createSessionMirror>, "register" | "unregister">;
  /** Without it a plugin can't keep a secret, and says so when it tries. */
  secrets?: IssueSourceSecrets;
  /** The public address of Paws, when it has one. Webhook addresses are shown under it. */
  publicUrl?: string | null;
  now?: () => number;
};

/** One source plugin as a workspace sees it on the Integrations page. */
export type IssueSourceListing = {
  source: string;
  label: string;
  state: "disconnected" | "connecting" | "connected";
  account: IssueSourceAccount | null;
  connectedAt: number | null;
  /** Why a connected source takes no work now. Null when it does. */
  problem: string | null;
  /** The path the source sends webhooks to. Null until the workspace has an install. */
  webhookPath: string | null;
  webhookUrl: string | null;
  settings: {
    schema: IssueSource["definition"]["configSchema"];
    /** Saved settings, without the ones the schema marks `writeOnly`. */
    values: Record<string, JsonValue>;
    /** The `writeOnly` settings that have a saved value. */
    secretsSet: string[];
    /** Null when the saved settings pass the schema; otherwise what is wrong. */
    problem: string | null;
  };
};

export type IssueSourceFailure = {
  ok: false;
  reason: "unknown_source" | "invalid_settings" | "already_connected" | "expired" | "failed";
  message: string;
};

export type IssueSourceConnectOutcome =
  | { ok: true; kind: "redirect"; url: string }
  | { ok: true; kind: "connected" }
  | IssueSourceFailure;

export type IssueSourceCallbackOutcome =
  | { ok: true; workspaceId: string; source: string }
  | IssueSourceFailure;

export type IssueSourceHealthRow = {
  workspaceId: string;
  source: string;
  id: string;
  label: string;
  ok: boolean;
  detail: string | null;
  fix: string | null;
};

export type IssueSources = ReturnType<typeof createIssueSources>;

type Active = {
  install: IssueSourceInstallRecord;
  source: IssueSource;
  provider: IssueProvider;
};

function failure(reason: IssueSourceFailure["reason"], message: string): IssueSourceFailure {
  return { ok: false, reason, message };
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "The source did not say why.";
}

function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

function recordOf(value: unknown): Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};
}

/** The top-level settings a schema marks `writeOnly`: tokens and other values never shown again. */
function writeOnlyKeys(schema: IssueSource["definition"]["configSchema"]): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const properties = recordOf((schema as Record<string, JsonValue>).properties);
  return Object.entries(properties)
    .filter(([, property]) => recordOf(property).writeOnly === true)
    .map(([name]) => name);
}

/**
 * The host of source plugins. It keeps one install of each source per workspace, runs the connect
 * flow, gives each connected install a webhook address and a catch-up poll through issue intake,
 * decides who may act through an install by its linked identities, and lends each plugin a storage
 * area that is emptied when the workspace disconnects.
 */
export function createIssueSources(options: IssueSourcesOptions) {
  const { db } = options;
  const now = options.now ?? Date.now;
  const publicUrl = options.publicUrl?.replace(/\/+$/, "") || null;
  const sources = new Map<string, IssueSource>();
  const validators = new Map<string, ValidateFunction>();
  const ajv = new Ajv2020({ addUsedSchema: false, strictTypes: false });
  for (const source of options.sources) {
    const { name, kind } = source.definition;
    if (kind !== "issue-provider") throw new Error(`Plugin "${name}" is not an issue provider.`);
    if (!SOURCE_NAME.test(name)) throw new Error(`Source plugin "${name}" has an invalid name.`);
    if (sources.has(name)) throw new Error(`Duplicate source plugin "${name}".`);
    let validate;
    try {
      validate = ajv.compile(source.definition.configSchema);
    } catch (error) {
      throw new Error(`Source plugin "${name}" has an invalid config schema.`, { cause: error });
    }
    if ("$async" in validate)
      throw new Error(`Source plugin "${name}" has an async config schema, which isn't supported.`);
    sources.set(name, source);
    validators.set(name, validate);
  }
  /** Connected installs that intake serves, by instance. */
  const active = new Map<string, Active>();

  function settingsProblem(source: IssueSource, config: unknown): string | null {
    const validate = validators.get(source.definition.name)!;
    if (validate(config ?? {})) return null;
    const first = validate.errors?.[0];
    const where = first?.instancePath ? first.instancePath.slice(1).replaceAll("/", ".") : "";
    return `${where ? `${where}: ` : ""}${first?.message ?? "the settings don't match"}`;
  }

  const webhookPath = (instance: string) => `${ISSUE_WEBHOOK_PREFIX}${instance}`;

  function contextOf(install: IssueSourceInstallRecord): IssueSourceContext {
    return {
      install: {
        id: install.id,
        workspaceId: install.workspaceId,
        instance: install.instance,
        webhookUrl: publicUrl === null ? null : `${publicUrl}${webhookPath(install.instance)}`,
      },
      config: (install.config ?? {}) as JsonValue,
      state: installState(db, install.id, {
        now,
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      }),
      identities: installIdentities(db, install, now),
      now,
    };
  }

  /**
   * Who may act through an install: the member the source account is linked to, or an invited
   * member with the email the source reports, who is linked from then on. Either way the person
   * must still be an active member of the install's own workspace.
   */
  function authorizerOf(install: IssueSourceInstallRecord) {
    return async (
      actor: ResolvedIssueActor,
    ): Promise<{ workspaceId: string; userId: string } | null> => {
      const linked = await db.run((q) => linkedIdentityMemberSteps(q, install.id, actor.id));
      if (linked !== null) return linked;
      const email = actor.email?.trim() ?? "";
      if (email.length === 0) return null;
      return db.transaction(function* (q) {
        if (
          sources.get(install.source)?.identify &&
          (yield* getWorkspaceSteps(q, install.workspaceId))?.organizationId === null
        )
          return null;
        const member = yield* activeMemberOfWorkspaceByEmailSteps(q, install.workspaceId, email);
        if (member === null) return null;
        const claimed = yield* linkIdentitySteps(q, {
          installId: install.id,
          workspaceId: install.workspaceId,
          externalId: actor.id,
          userId: member.userId,
          linkedBy: "email",
          now: now(),
        });
        return claimed ? member : null;
      });
    };
  }

  async function activate(install: IssueSourceInstallRecord, source: IssueSource) {
    deactivate(install.instance);
    const context = contextOf(install);
    const own = source.provider(context);
    const provider: IssueProvider = {
      ...own,
      async connection() {
        const connection = await own.connection();
        if (!connection.connected) return connection;
        const current = await db.run((q) =>
          issueSourceInstallSteps(q, install.workspaceId, install.source),
        );
        return current?.revokedAt == null
          ? connection
          : {
              connected: false,
              reason: `${source.label} removed Paws. Disconnect and connect ${source.label} again.`,
            };
      },
    };
    const sessionMirror = source.sessionMirror?.(context);
    const entry = {
      instance: install.instance,
      definition: source.definition,
      provider,
      ...(sessionMirror === undefined ? {} : { sessionMirror }),
      ...(source.pollIntervalMs === undefined ? {} : { pollIntervalMs: source.pollIntervalMs }),
    };
    const authorize = authorizerOf(install);
    options.intake.register(entry, {
      authorize,
      ...(source.identify && publicUrl
        ? { linkAccountUrl: dashboardUrl(publicUrl, "/settings/account") }
        : {}),
      install: { workspaceId: install.workspaceId, label: source.label },
      // The catch-up position lives in the install's storage area, so a disconnect clears it.
      cursor: {
        read: () => context.state.cursor(POLL_CURSOR),
        write: (cursor) => context.state.setCursor(POLL_CURSOR, cursor),
      },
      revoked: (at) =>
        db.run((q) => revokeIssueSourceInstallSteps(q, install.id, { revokedAt: at, now: now() })),
    });
    active.set(install.instance, { install, source, provider });
    await options.mirror.register(entry, { authorize, workspaceId: install.workspaceId });
  }

  function deactivate(instance: string) {
    if (!active.delete(instance)) return;
    options.intake.unregister(instance);
    options.mirror.unregister(instance);
  }

  /** Why the last browser sign-in of an install failed. The page shows it when it comes back. */
  const connectFailures = new Map<string, string>();

  async function finishConnect(
    install: IssueSourceInstallRecord,
    source: IssueSource,
    stateHash: string,
    connected: IssueSourceConnected,
  ): Promise<IssueSourceInstallRecord | null> {
    const account = connected.account;
    if (typeof account?.id !== "string" || account.id.length === 0)
      throw new Error("The source did not name the account it connected.");
    const actor: IssueProviderActor | undefined = connected.actor;
    const done = await db.transaction(function* (q) {
      const completed = yield* completeIssueSourceConnectSteps(q, install.id, {
        stateHash,
        account: { id: account.id, name: account.name ?? null },
        now: now(),
      });
      if (!completed) return null;
      if (actor !== undefined && install.connectedBy !== null)
        yield* linkIdentitySteps(q, {
          installId: install.id,
          workspaceId: install.workspaceId,
          externalId: actor.id,
          userId: install.connectedBy,
          linkedBy: "connect",
          now: now(),
        });
      return yield* issueSourceInstallSteps(q, install.workspaceId, install.source);
    });
    if (done === null) return null;
    try {
      await activate(done, source);
    } catch (error) {
      // An install Paws can't serve must not read as connected.
      await reset(done);
      throw error;
    }
    journal(`issue source connected source=${install.source} instance=${install.instance}`);
    return done;
  }

  /** Put an install back to disconnected and empty what it stored. */
  async function reset(install: IssueSourceInstallRecord) {
    deactivate(install.instance);
    await db.transaction((q) => disconnectIssueSourceSteps(q, install.id, now()));
  }

  /** Why a connected install takes no work now, or null when it does. */
  async function connectionProblem(
    install: IssueSourceInstallRecord | null,
  ): Promise<string | null> {
    const served = install?.state === "connected" ? active.get(install.instance) : undefined;
    if (served === undefined) return null;
    try {
      const connection = await served.provider.connection();
      return connection.connected ? null : connection.reason;
    } catch (error) {
      journalCaught(error, "issueSources.connectionProblem", null);
      return "Paws could not check this connection.";
    }
  }

  async function listingOf(
    source: IssueSource,
    install: IssueSourceInstallRecord | null,
  ): Promise<IssueSourceListing> {
    const schema = source.definition.configSchema;
    const hidden = new Set(writeOnlyKeys(schema));
    const saved = recordOf(install?.config);
    return {
      source: source.definition.name,
      label: source.label,
      state: install?.state ?? "disconnected",
      account: install?.state === "connected" ? install.account : null,
      connectedAt: install?.state === "connected" ? install.connectedAt : null,
      problem:
        (await connectionProblem(install)) ??
        (install === null ? null : (connectFailures.get(install.id) ?? null)),
      webhookPath: install === null ? null : webhookPath(install.instance),
      webhookUrl:
        install === null || publicUrl === null
          ? null
          : `${publicUrl}${webhookPath(install.instance)}`,
      settings: {
        schema,
        values: Object.fromEntries(Object.entries(saved).filter(([name]) => !hidden.has(name))),
        secretsSet: Object.keys(saved).filter((name) => hidden.has(name)),
        problem: settingsProblem(source, install?.config ?? {}),
      },
    };
  }

  return {
    async identities(workspaceId: string, userId: string) {
      const installs = await db.run((q) => issueSourceInstallsSteps(q, workspaceId));
      const links = await db.run((q) => memberSourceLinksSteps(q, workspaceId, userId));
      return installs.flatMap(({ source, state, id, revokedAt }) => {
        const plugin = sources.get(source);
        return plugin?.identify && state === "connected" && revokedAt === null
          ? [{ source, label: plugin.label, linked: links.some((link) => link.installId === id) }]
          : [];
      });
    },

    async identity(
      workspaceId: string,
      userId: string,
      name: string,
      callbackUrl: string,
      action: "link" | "unlink" | URLSearchParams,
    ) {
      const identify = sources.get(name)?.identify;
      const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      if (!identify || install?.state !== "connected" || install.revokedAt !== null) return false;
      const key = "member-link:" + hashState(userId);
      if (action === "unlink") {
        await db.transaction(function* (q) {
          yield* deleteIssueSourceValueSteps(q, install.id, "value", key);
          yield* unlinkMemberSourceSteps(q, install.id, userId);
        });
        return true;
      }
      const context = contextOf(install);
      try {
        if (action === "link") {
          const state = "link." + randomBytes(32).toString("base64url");
          const redirect = await identify.start(context, { state, callbackUrl });
          await db.transaction((q) =>
            setIssueSourceValueSteps(q, install.id, "value", key, hashState(state), now()),
          );
          return redirect.url;
        }
        const state = action.get("state");
        if (!state) return false;
        const ticket = [install.id, key, hashState(state)] as const;
        const cutoff = () => now() - CONNECT_STATE_TTL_MS;
        const claim = await db.run((q) => takeIdentityStateSteps(q, ...ticket, cutoff()));
        if (!claim || action.has("error")) return false;
        const externalId = await identify.callback(context, {
          state,
          callbackUrl,
          query: Object.fromEntries(action),
        });
        if (!externalId.trim()) return false;
        return db.transaction(function* (q) {
          if (!(yield* takeIdentityStateSteps(q, ...ticket, cutoff(), true))) return false;
          const current = yield* issueSourceInstallSteps(q, workspaceId, name);
          if (
            current?.state !== "connected" ||
            current.revokedAt !== null ||
            current.connectedAt !== install.connectedAt
          )
            return false;
          return yield* linkIdentitySteps(q, {
            installId: install.id,
            workspaceId,
            externalId,
            userId,
            linkedBy: "connect",
            now: now(),
          });
        });
      } catch {
        // Provider errors may contain a code or token.
        return false;
      }
    },

    /** The names of the source plugins this Paws has. */
    names: () => [...sources.keys()],

    /** Serve every connected install. Call once at startup, before intake starts. */
    async start() {
      const installs = await db.run((q) => issueSourceInstallsSteps(q, null));
      for (const install of installs) {
        const source = sources.get(install.source);
        if (source === undefined) {
          journal(
            `issue source skipped: no plugin source=${install.source} instance=${install.instance}`,
          );
          continue;
        }
        try {
          await activate(install, source);
        } catch (error) {
          journalCaught(error, "issueSources.start.activate", null);
        }
      }
    },

    async stop() {
      for (const instance of [...active.keys()]) deactivate(instance);
    },

    /** Every source plugin with the workspace's connect state. */
    async list(workspaceId: string): Promise<IssueSourceListing[]> {
      const installs = await db.run((q) => issueSourceInstallsSteps(q, workspaceId));
      const bySource = new Map(installs.map((install) => [install.source, install]));
      const listings = await Promise.all(
        [...sources.values()].map((source) =>
          listingOf(source, bySource.get(source.definition.name) ?? null),
        ),
      );
      return listings.sort((a, b) => a.label.localeCompare(b.label));
    },

    /**
     * Save a workspace's settings for a source, checked against the plugin's `configSchema`. A
     * `writeOnly` setting left out keeps its saved value. A connected install picks the new
     * settings up at once.
     */
    async saveSettings(
      workspaceId: string,
      name: string,
      config: unknown,
    ): Promise<{ ok: true; listing: IssueSourceListing } | IssueSourceFailure> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      if (typeof config !== "object" || config === null || Array.isArray(config))
        return failure("invalid_settings", "Send the settings as an object.");
      const install = await db.transaction((q) =>
        ensureIssueSourceInstallSteps(q, { workspaceId, source: name, now: now() }),
      );
      const saved = recordOf(install.config);
      const next: Record<string, unknown> = { ...(config as Record<string, unknown>) };
      for (const key of writeOnlyKeys(source.definition.configSchema))
        if (!(key in next) && key in saved) next[key] = saved[key];
      const problem = settingsProblem(source, next);
      if (problem !== null) return failure("invalid_settings", problem);
      await db.run((q) => setIssueSourceConfigSteps(q, install.id, next, now()));
      const current = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      if (current !== null && current.state === "connected") await activate(current, source);
      return { ok: true, listing: await listingOf(source, current) };
    },

    /**
     * Begin connecting a source for a workspace. The plugin either sends the browser to the source,
     * which comes back through `callback`, or connects at once from the saved settings.
     */
    async connect(
      workspaceId: string,
      name: string,
      request: { userId: string | null; callbackUrl: string },
    ): Promise<IssueSourceConnectOutcome> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      const install = await db.transaction((q) =>
        ensureIssueSourceInstallSteps(q, { workspaceId, source: name, now: now() }),
      );
      if (install.state === "connected")
        return failure("already_connected", `${source.label} is already connected.`);
      const problem = settingsProblem(source, install.config ?? {});
      if (problem !== null)
        return failure("invalid_settings", `Save the ${source.label} settings first: ${problem}`);
      const state = randomBytes(32).toString("base64url");
      const stateHash = hashState(state);
      const began = await db.run((q) =>
        beginIssueSourceConnectSteps(q, install.id, {
          stateHash,
          expiresAt: now() + CONNECT_STATE_TTL_MS,
          userId: request.userId,
          now: now(),
        }),
      );
      if (!began) return failure("already_connected", `${source.label} is already connected.`);
      connectFailures.delete(install.id);
      const connecting = { ...install, state: "connecting" as const, connectedBy: request.userId };
      try {
        const started = await source.start(contextOf(connecting), {
          callbackUrl: request.callbackUrl,
          state,
        });
        if (started.kind === "redirect") return { ok: true, kind: "redirect", url: started.url };
        const done = await finishConnect(connecting, source, stateHash, started);
        if (done === null) return failure("expired", "Another connect replaced this one.");
        return { ok: true, kind: "connected" };
      } catch (error) {
        journalCaught(error, "issueSources.connect", null);
        // A newer connect may hold the install by now; only undo our own.
        const current = await db.run((q) =>
          issueSourceInstallByConnectStateSteps(q, stateHash, now()),
        );
        if (current !== null) await reset(current);
        return failure("failed", `${source.label} could not connect: ${messageOf(error)}`);
      }
    },

    /**
     * Finish a connect the browser came back from. The `state` the source returns names the
     * install; it works once and only until it expires. `userId`, when the caller is signed in,
     * must be the member who began the connect.
     */
    async callback(
      name: string,
      request: {
        query: Readonly<Record<string, string>>;
        callbackUrl: string;
        userId: string | null;
      },
    ): Promise<IssueSourceCallbackOutcome> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      const { state, ...query } = request.query;
      const expired = failure(
        "expired",
        `This ${source.label} sign-in has expired or was already used. Connect again.`,
      );
      if (typeof state !== "string" || state.length === 0) return expired;
      const stateHash = hashState(state);
      const install = await db.run((q) =>
        issueSourceInstallByConnectStateSteps(q, stateHash, now()),
      );
      if (install === null || install.source !== name) return expired;
      if (request.userId !== null && install.connectedBy !== request.userId) return expired;
      try {
        const connected = await source.callback(contextOf(install), {
          query,
          callbackUrl: request.callbackUrl,
        });
        const done = await finishConnect(install, source, stateHash, connected);
        if (done === null) return expired;
        return { ok: true, workspaceId: install.workspaceId, source: name };
      } catch (error) {
        journalCaught(error, "issueSources.callback", null);
        connectFailures.set(install.id, `${source.label} could not connect: ${messageOf(error)}`);
        const current = await db.run((q) =>
          issueSourceInstallByConnectStateSteps(q, stateHash, now()),
        );
        if (current !== null) await reset(current);
        return failure("failed", `${source.label} could not connect: ${messageOf(error)}`);
      }
    },

    /**
     * Disconnect a workspace's install: its webhook address stops answering, the plugin gives up
     * the source's side, and everything the install stored is removed. The saved settings stay.
     */
    async disconnect(
      workspaceId: string,
      name: string,
    ): Promise<{ ok: true } | IssueSourceFailure> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      if (install === null || install.state === "disconnected") return { ok: true };
      deactivate(install.instance);
      if (install.state === "connected") {
        try {
          await source.disconnect(contextOf(install));
        } catch (error) {
          // The workspace's choice stands even when the source can't be told.
          journalCaught(error, "issueSources.disconnect", null);
        }
      }
      await db.transaction((q) => disconnectIssueSourceSteps(q, install.id, now()));
      journal(`issue source disconnected source=${name} instance=${install.instance}`);
      return { ok: true };
    },

    /**
     * Health rows of connected installs, for Doctor. A source that isn't connected has none. Name
     * a workspace to see only its installs.
     */
    async health(workspaceId?: string | null): Promise<IssueSourceHealthRow[]> {
      const rows: IssueSourceHealthRow[] = [];
      for (const { install, source, provider } of active.values()) {
        if (workspaceId != null && install.workspaceId !== workspaceId) continue;
        const base = { workspaceId: install.workspaceId, source: source.definition.name };
        try {
          for (const row of (await provider.health?.()) ?? [])
            rows.push({
              ...base,
              id: row.id,
              label: row.label,
              ok: row.ok,
              detail: row.detail ?? null,
              fix: row.ok ? null : (row.fix ?? null),
            });
        } catch (error) {
          journalCaught(error, "issueSources.health", null);
          rows.push({
            ...base,
            id: `${install.instance}.health`,
            label: `${source.label} health`,
            ok: false,
            detail: "The source's health check failed to run.",
            fix: null,
          });
        }
      }
      return rows;
    },
  };
}
