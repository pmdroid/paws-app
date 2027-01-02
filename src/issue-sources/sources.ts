import { dashboardUrl } from "../dashboard-links";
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
  memberSourceLinksSteps,
  unlinkMemberSourceSteps,
  takeIdentityStateSteps,
  deleteIssueSourceValueSteps,
  setIssueSourceValueSteps,
  revokeIssueSourceInstallSteps,
  moveIssueSourceInstallSteps,
  lockWorkRelationsSteps,
  sourceSiteUsageSteps,
  type Db,
  type IssueSourceInstallRecord,
  type Q,
  type Steps,
} from "../db";
import { ISSUE_WEBHOOK_PREFIX, type IssueIntake } from "../issue-intake";
import { journal, journalCaught } from "../journal";
import { pluginIdOf, type PluginValues } from "../plugin-settings";
import { PluginConfigError, SHIPPED_PLUGIN_IDS, wrongSetting } from "../plugins";
import type {
  IssueProvider,
  IssueProviderActor,
  IssueProviderHealthRow,
  IssueSource,
  IssueSourceAccount,
  IssueSourceConnected,
  IssueSourceContext,
  IssueSourceHost,
  PluginActionResult,
  ResolvedIssueActor,
} from "../plugins";
import type { createSessionMirror } from "../session-mirror";
import { issueSourceCallbackPath } from "./routes";
import { configOf, forgetSecretsSteps, sourceSettingsSteps } from "./settings";
import { installIdentities, installState, type IssueSourceSecrets } from "./state";

export const CONNECT_STATE_TTL_MS = 10 * 60_000;

export const POLL_CURSOR = "poll";

const SOURCE_NAME = /^[a-z][a-z0-9-]*$/;

export type IssueSourcesOptions = {
  db: Db;
  sources: readonly IssueSource[];
  host?: (source: string) => IssueSourceHost | undefined;
  intake: Pick<IssueIntake, "register" | "unregister">;
  mirror: Pick<ReturnType<typeof createSessionMirror>, "register" | "unregister">;
  /* Security: Without it a plugin can't keep a secret, and says so when it tries. */
  secrets?: IssueSourceSecrets;
  publicUrl?: string | null;
  /* Why: The public address for webhooks, from PAWS_WEBHOOK_URL. Without it, the public URL. */
  webhookUrl?: string | null;
  /* Why: A local Paws takes webhooks at an address of their own, and its dashboard has no public address. */
  local?: Readonly<{ webhookUrl: string | null; dashboardUrl: () => string }>;
  /* Why: What an admin has to do before new issues have a place, for the tracker's page. */
  placeFacts?: (workspaceId: string) => Promise<readonly { name: string; text: string }[]>;
  now?: () => number;
};

export type IssueSourceListing = {
  source: string;
  label: string;
  state: "disconnected" | "connecting" | "connected";
  account: IssueSourceAccount | null;
  problem: string | null;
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

/* Invariant: What stops a tracker's webhooks, in the tracker's own words. The overview shows it as it is. */
export type TrackerAlert = {
  id: string;
  label: string;
  text: string;
  fix: string | null;
  lastOkAt: number | null;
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

const wrong = ({ ok, level }: IssueProviderHealthRow) => !ok || level === "warn";

export function createIssueSources(options: IssueSourcesOptions) {
  const { db } = options;
  const now = options.now ?? Date.now;
  const publicUrl = options.publicUrl?.replace(/\/+$/, "") || null;
  const webhookOrigin = options.local
    ? options.local.webhookUrl
    : options.webhookUrl?.replace(/\/+$/, "") || publicUrl;
  const sources = new Map<string, IssueSource>();
  for (const source of options.sources) {
    const { name, kind } = source.definition;
    if (kind !== "issue-provider") throw new Error(`Plugin "${name}" is not an issue provider.`);
    if (!SOURCE_NAME.test(name)) throw new Error(`Source plugin "${name}" has an invalid name.`);
    if (sources.has(name)) throw new Error(`Duplicate source plugin "${name}".`);
    sources.set(name, source);
  }
  const active = new Map<string, Active>();
  const sourceOf = (pluginId: string) =>
    [...sources.values()].find(({ definition }) => pluginIdOf(definition) === pluginId);

  const settingsOf = ({ definition }: IssueSource, workspaceId: string) =>
    db.run((q) => sourceSettingsSteps(q, definition, workspaceId, options.secrets?.open));

  const webhookPath = (instance: string) => `${ISSUE_WEBHOOK_PREFIX}${instance}`;
  const webhookUrl = (instance: string) =>
    webhookOrigin === null ? null : webhookOrigin + webhookPath(instance);

  async function contextOf(
    install: IssueSourceInstallRecord,
    source: IssueSource,
  ): Promise<IssueSourceContext> {
    const settings = await settingsOf(source, install.workspaceId);
    const host = options.host?.(install.source);
    return {
      ...(host ? { host } : {}),
      install: {
        id: install.id,
        workspaceId: install.workspaceId,
        instance: install.instance,
        webhookUrl: webhookUrl(install.instance),
      },
      config: configOf(settings),
      state: installState(db, install.id, {
        now,
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      }),
      identities: installIdentities(db, install, now),
      now,
    };
  }

  // Security: A tracker with account linking requires the link. A matching email must not override an unlink or a revoked membership.
  function authorizerOf(install: IssueSourceInstallRecord) {
    return async (
      actor: ResolvedIssueActor,
    ): Promise<{ workspaceId: string; userId: string } | null> => {
      const linked = await db.run((q) => linkedIdentityMemberSteps(q, install.id, actor.id));
      if (linked !== null || sources.get(install.source)?.identify) return linked;
      const email = actor.email?.trim() ?? "";
      if (email.length === 0) return null;
      return db.transaction(function* (q) {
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

  const canIdentify = ({ identify }: IssueSource, context: IssueSourceContext) =>
    identify !== undefined && (identify.ready?.(context) ?? true);

  async function activate(install: IssueSourceInstallRecord, source: IssueSource) {
    const context = await contextOf(install, source);
    deactivate(install.instance);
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
    const dashboard = publicUrl ?? options.local?.dashboardUrl();
    options.intake.register(entry, {
      authorize,
      ...(canIdentify(source, context) && dashboard
        ? { linkAccountUrl: dashboardUrl(dashboard, "/settings/connections") }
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

  /* Why: The browser comes back from the tracker by itself, so the page shows afterwards why it didn't work. Kept until the next try. */
  const failures = new Map<string, string>();
  const noteOf = (workspaceId: string, name: string, userId = "") =>
    [workspaceId, name, userId].join("\n");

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
    if (install?.state !== "connected") return null;
    const served = active.get(install.instance);
    if (served === undefined) return "Paws can't use these settings. Check them and save again.";
    try {
      const connection = await served.provider.connection();
      return connection.connected ? null : connection.reason;
    } catch (error) {
      journalCaught(error, "issueSources.connectionProblem", null);
      return "Paws could not check this connection.";
    }
  }

  async function healthOf({ install, source, provider }: Active): Promise<IssueSourceHealthRow[]> {
    const base = { workspaceId: install.workspaceId, source: source.definition.name };
    try {
      const late = Symbol("late");
      let timer: Timer | undefined;
      const answer = await Promise.race([
        Promise.all([provider.health?.() ?? [], provider.webhookHealth?.() ?? null]),
        new Promise<typeof late>((resolve) => {
          timer = setTimeout(() => resolve(late), SOURCE_HEALTH_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      // Invariant: A source that answers late is slow, not broken, so its row passes with a warning.
      if (answer === late)
        return [
          {
            ...base,
            id: `${install.instance}.health`,
            label: `${source.label} health`,
            ok: true,
            level: "warn",
            detail: `${source.label} didn't answer within ${SOURCE_HEALTH_TIMEOUT_MS / 1000} seconds.`,
            fix: null,
          },
        ];
      const [rows, webhook] = answer;
      return [...rows, ...(webhook ? [webhook] : [])].map((row) => ({
        ...base,
        id: row.id,
        label: row.label,
        ok: row.ok,
        ...(row.ok && row.level ? { level: row.level } : {}),
        detail: row.detail ?? null,
        fix: wrong(row) ? (row.fix ?? null) : null,
      }));
    } catch (error) {
      journalCaught(error, "issueSources.health", null);
      return [
        {
          ...base,
          id: `${install.instance}.health`,
          label: `${source.label} health`,
          ok: false,
          detail: "The source's health check failed to run.",
          fix: null,
        },
      ];
    }
  }

  async function listingOf(
    source: IssueSource,
    workspaceId: string,
    install: IssueSourceInstallRecord | null,
  ): Promise<IssueSourceListing> {
    const { name } = source.definition;
    const connected = install?.state === "connected";
    return {
      source: name,
      label: source.label,
      state: install?.state ?? "disconnected",
      account: connected ? install.account : null,
      problem: connected
        ? await connectionProblem(install)
        : (failures.get(noteOf(workspaceId, name)) ?? null),
    };
  }

  async function changeIdentity(
    workspaceId: string,
    userId: string,
    name: string,
    callbackUrl: string,
    action: "link" | "unlink" | URLSearchParams,
  ) {
    const source = sources.get(name);
    const identify = source?.identify;
    const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
    if (!source || !identify || install?.state !== "connected" || install.revokedAt !== null)
      return false;
    const key = "member-link:" + hashState(userId);
    if (action === "unlink") {
      await db.transaction(function* (q) {
        yield* deleteIssueSourceValueSteps(q, install.id, "value", key);
        yield* unlinkMemberSourceSteps(q, install.id, userId);
      });
      return true;
    }
    try {
      const context = await contextOf(install, source);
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
  }

  return {
    async identities(workspaceId: string, userId: string) {
      const installs = await db.run((q) => issueSourceInstallsSteps(q, workspaceId));
      const links = await db.run((q) => memberSourceLinksSteps(q, workspaceId, userId));
      const found = await Promise.all(
        installs.map(async (install) => {
          const { source, state, id, revokedAt } = install;
          const plugin = sources.get(source);
          if (!plugin || state !== "connected" || revokedAt !== null) return [];
          if (!canIdentify(plugin, await contextOf(install, plugin))) return [];
          return [
            { source, label: plugin.label, linked: links.some((link) => link.installId === id) },
          ];
        }),
      );
      return found.flat();
    },

    async identity(...request: Parameters<typeof changeIdentity>) {
      const [workspaceId, userId, name, , action] = request;
      const result = await changeIdentity(...request);
      const note = noteOf(workspaceId, name, userId);
      if (result === false && action instanceof URLSearchParams && sources.has(name))
        failures.set(note, "Your account could not be linked. Try again.");
      else failures.delete(note);
      return result;
    },

    names: () => [...sources.keys()],
    plugins: [...sources.values()] as readonly IssueSource[],
    settingsOf,

    /* Why: What a tracker's own page shows. Reads only what is saved, so nothing is made yet for a tracker without settings. */
    async status(workspaceId: string, name: string) {
      const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      const listing = await listingOf(sources.get(name)!, workspaceId, install);
      const account = listing.account && (listing.account.name ?? listing.account.id);
      const served = install?.state === "connected" ? active.get(install.instance) : undefined;
      const newIssues = await served?.provider.createProblem?.().catch((error: unknown) => {
        journalCaught(error, "issueSources.createProblem", null);
        return null;
      });
      return {
        connected: listing.state === "connected",
        facts: [
          ...(account ? [{ name: "Account", text: account }] : []),
          ...(listing.problem ? [{ name: "Problem", text: listing.problem }] : []),
          ...(newIssues ? [{ name: "New issues", text: newIssues }] : []),
          ...(served ? ((await options.placeFacts?.(workspaceId)) ?? []) : []),
        ],
      };
    },
    linkProblem: (workspaceId: string, name: string, userId: string) =>
      failures.get(noteOf(workspaceId, name, userId)) ?? null,

    /* Why: The webhook address goes into the tracker's app before Paws has its credentials, so its install, which holds no secret, is made here. */
    async addresses(workspaceId: string, name: string, origin: string) {
      if (!sources.has(name)) return {};
      const install =
        webhookOrigin === null
          ? null
          : await db.transaction((q) =>
              ensureIssueSourceInstallSteps(q, { workspaceId, source: name, now: now() }),
            );
      return {
        "callback-url": origin + issueSourceCallbackPath(name),
        "webhook-url": install && webhookUrl(install.instance),
      };
    },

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

    activeFor: (workspaceId: string, name: string) =>
      [...active.values()].find(
        ({ install }) => install.workspaceId === workspaceId && install.source === name,
      ) ?? null,
    activeIn: (workspaceId: string) =>
      [...active.values()].filter(({ install }) => install.workspaceId === workspaceId),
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
          .map((source) =>
            listingOf(source, workspaceId, bySource.get(source.definition.name) ?? null),
          ),
      );
      return listings.sort((a, b) => a.label.localeCompare(b.label));
    },

    /* Security: Runs in the transaction that saves a tracker's settings, before them. It throws to refuse the save. */
    *savingSteps(
      q: Q,
      change: { pluginId: string; workspaceId: string; values: PluginValues },
    ): Steps<void> {
      const source = sourceOf(change.pluginId);
      if (!source) return;
      const { workspaceId } = change;
      const { definition } = source;
      // Security: Serialize site changes with startWorkFromIssue, including starts already in flight.
      yield* lockWorkRelationsSteps(q, workspaceId);
      const install = yield* ensureIssueSourceInstallSteps(q, {
        workspaceId,
        source: definition.name,
        now: now(),
      });
      const saved = yield* sourceSettingsSteps(q, definition, workspaceId, undefined);
      const previous = source.site && (install.account?.id ?? source.site(saved.values));
      if (!previous || previous === source.site?.(change.values)) return;
      const { work, updates } = yield* sourceSiteUsageSteps(q, install.instance);
      if (work)
        throw new PluginConfigError(
          `${previous} has ${work} active work item${work === 1 ? "" : "s"}. Finish or stop ${work === 1 ? "it" : "them"} before changing sites.`,
        );
      if (updates)
        throw new PluginConfigError(
          `${previous} has ${updates} pending update${updates === 1 ? "" : "s"}. Wait for delivery before changing sites.`,
        );
      if (install.state === "connected")
        throw new PluginConfigError(`Disconnect ${previous} before changing sites.`);
      yield* moveIssueSourceInstallSteps(q, install, now());
      // Security: The new site must never get the token of the old one.
      yield* forgetSecretsSteps(q, definition, workspaceId);
    },

    /* Why: A connected tracker works with the new settings and secrets at once. */
    async settingsChanged(workspaceId: string, pluginId: string): Promise<void> {
      const source = sourceOf(pluginId);
      if (!source) return;
      const read = () =>
        db.run((q) => issueSourceInstallSteps(q, workspaceId, source.definition.name));
      const install = await read();
      if (install?.state !== "connected") return;
      try {
        await activate(install, source);
      } catch (error) {
        // Why: The settings are saved. The page then says that Paws can't use them.
        journalCaught(error, "issueSources.settingsChanged", null);
      }
      // Invariant: A disconnect in between wins.
      if ((await read())?.state !== "connected") deactivate(install.instance);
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
      const settings = await settingsOf(source, workspaceId);
      const install = await db.transaction((q) =>
        ensureIssueSourceInstallSteps(q, { workspaceId, source: name, now: now() }),
      );
      if (install.state === "connected")
        return failure("already_connected", `${source.label} is already connected.`);
      if (source.site && install.account && install.account.id !== source.site(settings.values))
        return failure(
          "invalid_settings",
          "Save the tracker site and its credentials before reconnecting.",
        );
      if (!settings.complete) {
        const missing = wrongSetting(source.definition.settings!, settings.values);
        return failure(
          "invalid_settings",
          missing ? `Save "${missing}" first.` : `Save the ${source.label} settings first.`,
        );
      }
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
      failures.delete(noteOf(workspaceId, name));
      const connecting = { ...install, state: "connecting" as const, connectedBy: request.userId };
      try {
        const started = await source.start(await contextOf(connecting, source), {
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
        // Why: The workspace the browser is signed in to, whose page then says what went wrong.
        workspaceId?: string;
      },
    ): Promise<IssueSourceCallbackOutcome> {
      const source = sources.get(name);
      if (source === undefined) return failure("unknown_source", `Paws has no source "${name}".`);
      const { state, ...query } = request.query;
      const refuse = (
        reason: "expired" | "failed",
        message: string,
        workspaceId = request.workspaceId,
      ) => {
        if (workspaceId !== undefined) failures.set(noteOf(workspaceId, name), message);
        return failure(reason, message);
      };
      const expired = () =>
        refuse(
          "expired",
          `This ${source.label} sign-in has expired or was already used. Connect again.`,
        );
      if (typeof state !== "string" || state.length === 0) return expired();
      const stateHash = hashState(state);
      const install = await db.run((q) =>
        issueSourceInstallByConnectStateSteps(q, stateHash, now()),
      );
      if (install === null || install.source !== name) return expired();
      if (request.userId !== null && install.connectedBy !== request.userId) return expired();
      try {
        const connected = await source.callback(await contextOf(install, source), {
          query,
          callbackUrl: request.callbackUrl,
        });
        const done = await finishConnect(install, source, stateHash, connected);
        if (done === null) return expired();
        failures.delete(noteOf(install.workspaceId, name));
        return { ok: true, workspaceId: install.workspaceId, source: name };
      } catch (error) {
        journalCaught(error, "issueSources.callback", null);
        const current = await db.run((q) =>
          issueSourceInstallByConnectStateSteps(q, stateHash, now()),
        );
        if (current !== null) await reset(current);
        return refuse(
          "failed",
          `${source.label} could not connect: ${messageOf(error)}`,
          install.workspaceId,
        );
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
      deactivate(install.instance);
      // Security: A legacy site mismatch must not send a webhook deletion to the replacement site.
      const settings = await settingsOf(source, workspaceId);
      const originalSite =
        source.site && install.account && source.site(settings.values) !== install.account.id
          ? install.account.id
          : null;
      if (install.state === "connected" && !originalSite) {
        try {
          await source.disconnect(await contextOf(install, source));
        } catch (error) {
          journalCaught(error, "issueSources.disconnect", null);
        }
      }
      await db.transaction((q) => disconnectIssueSourceSteps(q, install.id, now(), originalSite));
      journal(`issue source disconnected source=${name} instance=${install.instance}`);
      return { ok: true };
    },

    async check(workspaceId: string, name: string): Promise<PluginActionResult> {
      const install = await db.run((q) => issueSourceInstallSteps(q, workspaceId, name));
      const served = install?.state === "connected" ? active.get(install.instance) : undefined;
      const problem =
        install?.state === "connected"
          ? await connectionProblem(install)
          : "Paws is not connected to it. Connect it first.";
      const { label } = sources.get(name)!;
      if (problem !== null || served === undefined)
        return {
          kind: "status",
          state: "rejected",
          facts: [{ name: label, text: problem ?? "Paws could not check this connection." }],
        };
      const rows = await healthOf(served);
      return {
        kind: "status",
        state: rows.some((row) => !row.ok || row.level === "warn") ? "limited" : "working",
        facts: rows.map((row) => ({
          name: row.label,
          text: [row.detail ?? (row.ok ? "Works." : "Doesn't work."), row.fix]
            .filter(Boolean)
            .join(" "),
        })),
      };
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
      for (const served of active.values())
        if (workspaceId == null || served.install.workspaceId === workspaceId)
          rows.push(...(await healthOf(served)));
      return rows;
    },

    async alerts(workspaceId: string): Promise<TrackerAlert[]> {
      const alerts: TrackerAlert[] = [];
      for (const { install, source, provider } of active.values()) {
        if (install.workspaceId !== workspaceId || !provider.webhookHealth) continue;
        const row = await provider.webhookHealth().catch((error: unknown) => {
          journalCaught(error, "issueSources.alerts", null);
          return null;
        });
        if (!row || !wrong(row)) continue;
        alerts.push({
          id: pluginIdOf(source.definition),
          label: source.label,
          text: row.detail ?? row.label,
          fix: row.fix ?? null,
          lastOkAt: row.lastOkAt ?? null,
        });
      }
      return alerts;
    },
  };
}
