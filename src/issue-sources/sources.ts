import { dashboardUrl } from "../dashboard-links";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { createHash, randomBytes } from "node:crypto";
import {
  activeMemberOfWorkspaceByEmailSteps,
  lockWorkspacePluginSwitchesSteps,
  workspacePluginOffSteps,
  workspacePluginSwitchesSteps,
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
  lockWorkRelationsSteps,
  sourceSiteUsageSteps,
  type Db,
  type IssueSourceInstallRecord,
} from "../db";
import { ISSUE_WEBHOOK_PREFIX, type IssueIntake } from "../issue-intake";
import { journal, journalCaught } from "../journal";
import { SHIPPED_PLUGIN_IDS } from "../plugins";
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

export const CONNECT_STATE_TTL_MS = 10 * 60_000;

export const POLL_CURSOR = "poll";

const SOURCE_NAME = /^[a-z][a-z0-9-]*$/;

export type IssueSourcesOptions = {
  db: Db;
  sources: readonly IssueSource[];
  intake: Pick<IssueIntake, "register" | "unregister">;
  mirror: Pick<ReturnType<typeof createSessionMirror>, "register" | "unregister">;
  /* Security: Without it a plugin can't keep a secret, and says so when it tries. */
  secrets?: IssueSourceSecrets;
  publicUrl?: string | null;
  /* Why: A local Paws takes webhooks at an address of their own, and its dashboard has no public address. */
  local?: Readonly<{ webhookUrl: string | null; dashboardUrl: () => string }>;
  /* Security: The source people sign in with. Disconnecting it would lock everyone out. */
  signIn?: { source: string; reconnectUrl: string };
  now?: () => number;
};

export type IssueSourceListing = {
  source: string;
  label: string;
  state: "disconnected" | "connecting" | "connected";
  account: IssueSourceAccount | null;
  connectedAt: number | null;
  problem: string | null;
  /* Invariant: The path the source sends webhooks to. Null until the workspace has an install. */
  webhookPath: string | null;
  webhookUrl: string | null;
  settings: {
    schema: IssueSource["definition"]["configSchema"];
    /* Invariant: Saved settings, without the ones the schema marks `writeOnly`. */
    values: Record<string, JsonValue>;
    secretsSet: string[];
    /* Why: Null when the saved settings pass the schema; otherwise what is wrong. */
    problem: string | null;
  };
};

export type IssueSourceFailure = {
  ok: false;
  reason:
    | "unknown_source"
    | "invalid_settings"
    | "already_connected"
    | "in_use"
    | "expired"
    | "failed";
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
  level?: "note" | "warn";
};

const SOURCE_HEALTH_TIMEOUT_MS = 10_000;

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

/* Invariant: The top-level settings a schema marks `writeOnly`: tokens and other values never shown again. */
function writeOnlyKeys(schema: IssueSource["definition"]["configSchema"]): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const properties = recordOf((schema as Record<string, JsonValue>).properties);
  return Object.entries(properties)
    .filter(([, property]) => recordOf(property).writeOnly === true)
    .map(([name]) => name);
}

export function createIssueSources(options: IssueSourcesOptions) {
  const { db } = options;
  const now = options.now ?? Date.now;
  const publicUrl = options.publicUrl?.replace(/\/+$/, "") || null;
  const webhookOrigin = options.local ? options.local.webhookUrl : publicUrl;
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
      validate = ajv.compile(source.definition.configSchema ?? false);
    } catch (error) {
      throw new Error(`Source plugin "${name}" has an invalid config schema.`, { cause: error });
    }
    if ("$async" in validate)
      throw new Error(`Source plugin "${name}" has an async config schema, which isn't supported.`);
    sources.set(name, source);
    validators.set(name, validate);
  }
  const active = new Map<string, Active>();

  function settingsProblem(source: IssueSource, config: unknown): string | null {
    const validate = validators.get(source.definition.name)!;
    if (validate(config ?? {})) return null;
    const first = validate.errors?.[0];
    const where = first?.instancePath ? first.instancePath.slice(1).replaceAll("/", ".") : "";
    return `${where ? `${where}: ` : ""}${first?.message ?? "the settings don't match"}`;
  }

  const webhookPath = (instance: string) => `${ISSUE_WEBHOOK_PREFIX}${instance}`;
  const webhookUrl = (instance: string) =>
    webhookOrigin === null ? null : webhookOrigin + webhookPath(instance);

  function contextOf(install: IssueSourceInstallRecord): IssueSourceContext {
    return {
      install: {
        id: install.id,
        workspaceId: install.workspaceId,
        instance: install.instance,
        webhookUrl: webhookUrl(install.instance),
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

  /* Invariant: Who may act through an install: the member the source account is linked to, or an invited member with the email the source reports, who is linked from then on. Either way the person must still be an active member of the install's own workspace. */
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

  function canIdentify({ identify }: IssueSource, install: IssueSourceInstallRecord): boolean {
    return identify !== undefined && (identify.ready?.(contextOf(install)) ?? true);
  }

  async function activate(install: IssueSourceInstallRecord, source: IssueSource) {
    deactivate(install.instance);
    const context = contextOf(install);
    if (source.site && source.site(context.config) !== install.account?.id)
      throw new Error("The tracker site changed. Disconnect and connect it again.");
    const own = source.provider(context);
    const provider: IssueProvider = {
      ...own,
      async connection() {
        const connection = await own.connection();
        if (!connection.connected) return connection;
        const current = await db.run((q) =>
          issueSourceInstallSteps(q, install.workspaceId, install.source),
        );
        return current?.instance === install.instance &&
          current.state === "connected" &&
          current.revokedAt === null
          ? connection
          : {
              connected: false,
              reason:
                options.signIn?.source === install.source
                  ? `${source.label} removed Paws. A ${source.label} admin reconnects it at ${options.signIn.reconnectUrl}.`
                  : `${source.label} removed Paws. Disconnect and connect ${source.label} again.`,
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
    const dashboard = publicUrl ?? options.local?.dashboardUrl();
    options.intake.register(entry, {
      authorize,
      ...(canIdentify(source, install) && dashboard
        ? { linkAccountUrl: dashboardUrl(dashboard, "/settings/account") }
        : {}),
      install: { workspaceId: install.workspaceId, label: source.label },
      // Why: The catch-up position lives in the install's storage area, so a disconnect clears it.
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
      // Invariant: An install Paws can't serve must not read as connected.
      await reset(done);
      throw error;
    }
    journal(`issue source connected source=${install.source} instance=${install.instance}`);
    return done;
  }

  async function reset(install: IssueSourceInstallRecord) {
    deactivate(install.instance);
    await db.transaction((q) => disconnectIssueSourceSteps(q, install.id, now()));
  }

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
      // Why: Nothing reaches the webhooks of a local Paws without an address of their own.
      webhookPath:
        install === null || (options.local && webhookOrigin === null)
          ? null
          : webhookPath(install.instance),
      webhookUrl: install === null ? null : webhookUrl(install.instance),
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
      return installs.flatMap((install) => {
        const { source, state, id, revokedAt } = install;
        const plugin = sources.get(source);
        return plugin && canIdentify(plugin, install) && state === "connected" && revokedAt === null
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
        return false;
      }
    },

    names: () => [...sources.keys()],

    /* Invariant: Serve every connected install. Call once at startup, before intake starts. */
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

    available: () =>
      [...sources.values()].map((source) => ({
        id: "issue-provider:" + source.definition.name,
        label: source.label,
      })),

    async list(workspaceId: string): Promise<IssueSourceListing[]> {
      const { installs, off } = await db.run(function* (q) {
        return {
          installs: yield* issueSourceInstallsSteps(q, workspaceId),
          off: (yield* workspacePluginSwitchesSteps(q, workspaceId)).off,
        };
      });
      const bySource = new Map(installs.map((install) => [install.source, install]));
      const listings = await Promise.all(
        [...sources.values()]
          .filter((source) => !off.includes("issue-provider:" + source.definition.name))
          .map((source) => listingOf(source, bySource.get(source.definition.name) ?? null)),
      );
      return listings.sort((a, b) => a.label.localeCompare(b.label));
    },

    async saveSettings(
      workspaceId: string,
      name: string,
      config: unknown,
    ): Promise<{ ok: true; listing: IssueSourceListing } | IssueSourceFailure> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      if (typeof config !== "object" || config === null || Array.isArray(config))
        return failure("invalid_settings", "Send the settings as an object.");
      const current = await db.transaction(function* (q) {
        // Security: Serialize site changes with startWorkFromIssue, including starts already in flight.
        yield* lockWorkRelationsSteps(q, workspaceId);
        const install = yield* ensureIssueSourceInstallSteps(q, {
          workspaceId,
          source: name,
          now: now(),
        });
        const saved = recordOf(install.config);
        const next = recordOf({ ...config });
        const previous = source.site && (install.account?.id ?? source.site(saved));
        const switching = !!previous && previous !== source.site?.(next);
        if (switching) {
          const { work, updates } = yield* sourceSiteUsageSteps(q, install.instance);
          if (work)
            return failure(
              "invalid_settings",
              `${previous} has ${work} active work item${work === 1 ? "" : "s"}. Finish or stop ${work === 1 ? "it" : "them"} before changing sites.`,
            );
          if (updates)
            return failure(
              "invalid_settings",
              `${previous} has ${updates} pending update${updates === 1 ? "" : "s"}. Wait for delivery before changing sites.`,
            );
          if (install.state !== "disconnected")
            return failure("invalid_settings", `Disconnect ${previous} before changing sites.`);
        } else if (!source.site || source.site(saved) === source.site(next)) {
          for (const key of writeOnlyKeys(source.definition.configSchema))
            if (!(key in next) && saved[key] !== undefined) next[key] = saved[key];
        }
        const problem = settingsProblem(source, next);
        if (problem !== null) return failure("invalid_settings", problem);
        yield* setIssueSourceConfigSteps(q, install.id, next, now(), switching ? name : undefined);
        return yield* issueSourceInstallSteps(q, workspaceId, name);
      });
      if (current && "ok" in current) return current;
      if (current !== null && current.state === "connected") await activate(current, source);
      return { ok: true, listing: await listingOf(source, current) };
    },

    async connect(
      workspaceId: string,
      name: string,
      request: { userId: string | null; callbackUrl: string },
    ): Promise<IssueSourceConnectOutcome> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      if (await db.run((q) => workspacePluginOffSteps(q, workspaceId, "issue-provider:" + name)))
        return failure("in_use", source.label + " is off for this workspace.");
      const install = await db.transaction((q) =>
        ensureIssueSourceInstallSteps(q, { workspaceId, source: name, now: now() }),
      );
      if (install.state === "connected")
        return failure("already_connected", `${source.label} is already connected.`);
      if (
        source.site &&
        install.account &&
        install.account.id !== source.site(recordOf(install.config))
      )
        return failure(
          "invalid_settings",
          "Save the tracker site and its credentials before reconnecting.",
        );
      const problem = settingsProblem(source, install.config ?? {});
      if (problem !== null)
        return failure("invalid_settings", `Save the ${source.label} settings first: ${problem}`);
      const state = randomBytes(32).toString("base64url");
      const stateHash = hashState(state);
      const began = await db.transaction(function* (q) {
        yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
        if (yield* workspacePluginOffSteps(q, workspaceId, "issue-provider:" + name)) return "off";
        return yield* beginIssueSourceConnectSteps(q, install.id, {
          stateHash,
          expiresAt: now() + CONNECT_STATE_TTL_MS,
          userId: request.userId,
          now: now(),
        });
      });
      if (began === "off") return failure("in_use", source.label + " is off for this workspace.");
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
        const current = await db.run((q) =>
          issueSourceInstallByConnectStateSteps(q, stateHash, now()),
        );
        if (current !== null) await reset(current);
        return failure("failed", `${source.label} could not connect: ${messageOf(error)}`);
      }
    },

    /* Invariant: Finish a connect the browser came back from. The `state` the source returns names the install; it works once and only until it expires. `userId`, when the caller is signed in, must be the member who began the connect. */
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

    async disconnect(
      workspaceId: string,
      name: string,
    ): Promise<{ ok: true } | IssueSourceFailure> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      if (install === null || install.state === "disconnected") return { ok: true };
      if (options.signIn?.source === name && install.state === "connected")
        return failure(
          "in_use",
          `People sign in to Paws with ${source.label}, so it can't be disconnected here. If it stopped working, a ${source.label} admin reconnects it at ${options.signIn.reconnectUrl}.`,
        );
      deactivate(install.instance);
      // Security: A legacy site mismatch must not send a webhook deletion to the replacement site.
      const originalSite =
        source.site &&
        install.account &&
        source.site(recordOf(install.config)) !== install.account.id
          ? install.account.id
          : null;
      if (install.state === "connected" && !originalSite) {
        try {
          await source.disconnect(contextOf(install));
        } catch (error) {
          journalCaught(error, "issueSources.disconnect", null);
        }
      }
      await db.transaction((q) => disconnectIssueSourceSteps(q, install.id, now(), originalSite));
      journal(`issue source disconnected source=${name} instance=${install.instance}`);
      return { ok: true };
    },

    async health(workspaceId?: string | null): Promise<IssueSourceHealthRow[]> {
      const rows: IssueSourceHealthRow[] = [];
      const shipped = SHIPPED_PLUGIN_IDS["issue-provider"];
      const installs = await db.run((q) => issueSourceInstallsSteps(q, workspaceId ?? null));
      for (const install of installs) {
        const { source } = install;
        if (install.state !== "connected" || sources.has(source) || shipped.includes(source))
          continue;
        rows.push({
          workspaceId: install.workspaceId,
          source,
          id: `${install.instance}.plugin`,
          label: `${source} plugin`,
          ok: false,
          detail: `The plugin "${source}" is connected, but it isn't running. Its issues wait.`,
          fix: "An admin has to install the plugin again or fix why it didn't start, then restart Paws.",
        });
      }
      for (const { install, source, provider } of active.values()) {
        if (workspaceId != null && install.workspaceId !== workspaceId) continue;
        const base = { workspaceId: install.workspaceId, source: source.definition.name };
        try {
          const late = Symbol("late");
          let timer: Timer | undefined;
          const answer = await Promise.race([
            provider.health?.() ?? Promise.resolve([]),
            new Promise<typeof late>((resolve) => {
              timer = setTimeout(() => resolve(late), SOURCE_HEALTH_TIMEOUT_MS);
            }),
          ]).finally(() => clearTimeout(timer));
          // Invariant: A source that answers late is slow, not broken, so its row passes with a warning.
          if (answer === late) {
            rows.push({
              ...base,
              id: `${install.instance}.health`,
              label: `${source.label} health`,
              ok: true,
              level: "warn",
              detail: `${source.label} didn't answer within ${SOURCE_HEALTH_TIMEOUT_MS / 1000} seconds.`,
              fix: null,
            });
            continue;
          }
          for (const row of answer)
            rows.push({
              ...base,
              id: row.id,
              label: row.label,
              ok: row.ok,
              ...(row.ok && row.level ? { level: row.level } : {}),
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
