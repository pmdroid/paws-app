import { createHash, createHmac, randomBytes } from "node:crypto";
import { LINEAR_PROVIDER } from "../../../../src/plugins/bundled-host";
import { journalCaught } from "../../../../src/plugins/bundled-host";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type IssueConnectionChange,
  type IssueProvider,
  type IssueProviderConnection,
  type IssueProviderEvent,
  type IssueProviderHealthRow,
  type IssueSource,
  type IssueSourceConnected,
  type IssueSourceContext,
  type IssueSourceSignIn,
  type IssueSourceState,
  type JsonValue,
} from "../../../../src/plugins/api";
import { createLinearAccessReads } from "./access";
import { parseLinearAdministration } from "./administration";
import { createIntakePollSource } from "./catchup";
import { createLinearClient, LinearHttpError, type LinearClient } from "./graphql";
import { createLinearFileTransfer } from "./files";
import {
  createSessionStarter,
  type LinearSessionTarget,
  type StartedLinearSession,
  type CreatedLinearSession,
} from "./start-session";
import { createLinearIssueDelegation } from "./issue-delegation";
import { assignmentStarts, type IssueHistory } from "./plugin-redelegation";
import { createLinearIssueProvider } from "./issue-provider";
import {
  cacheLinearMemberships,
  createLinearMembershipReads,
  type LinearMemberIdentity,
} from "./membership";
import {
  exchangeLinearCode,
  LINEAR_ACTOR,
  LINEAR_APP_SCOPES,
  linearAuthorizeUrl,
  LinearReconnectError,
  refreshLinearToken,
  type EnvSource,
  type FetchLike,
  type LinearAuth,
  type StoredLinearToken,
} from "./oauth";
import { isRecord, readString } from "./read";
import { linearConnectionChangedEvent } from "./source-events";
import { createLinearProjectIssues } from "./project-issues";
import { createLinearTracker } from "./tracker";
import { parseAgentEvent } from "./webhook";
import {
  createLinearSessionMirror,
  linearMirrorSettings,
  type LinearSessionMirror,
  type LinearSessionMirrorOptions,
} from "./session-mirror";

export const LINEAR_SOURCE_ENV = {
  clientId: "LINEAR_CLIENT_ID",
  clientSecret: "LINEAR_CLIENT_SECRET",
  webhookSecret: "LINEAR_WEBHOOK_SECRET",
  webhooks: "PAWS_WEBHOOKS",
  team: ["LINEAR_TEAM_ID", "LINEAR_TEAM"],
  appUserId: "LINEAR_APP_USER_ID",
  organizationId: "LINEAR_ORGANIZATION_ID",
  accessToken: "LINEAR_ACCESS_TOKEN",
  refreshToken: "LINEAR_REFRESH_TOKEN",
} as const;

const TEXT = { type: "string", minLength: 1, maxLength: 4096, pattern: "^\\S+$" } as const;

export const linearSourceDefinition = definePlugin({
  kind: "issue-provider",
  name: LINEAR_PROVIDER,
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: {
    type: "object",
    properties: {
      clientId: {
        ...TEXT,
        title: "OAuth client ID",
        description: `From the Paws app in Linear. ${LINEAR_SOURCE_ENV.clientId} wins when it is set.`,
      },
      clientSecret: {
        ...TEXT,
        writeOnly: true,
        title: "OAuth client secret",
        description: `Saving a new one rotates it. ${LINEAR_SOURCE_ENV.clientSecret} wins when it is set.`,
      },
      webhookSecret: {
        ...TEXT,
        writeOnly: true,
        title: "Webhook signing secret",
        description: `Saving a new one rotates it. ${LINEAR_SOURCE_ENV.webhookSecret} wins when it is set.`,
      },
      webhooks: {
        type: "boolean",
        title: "Take webhooks",
        description: `Off: Paws polls Linear and checks no webhook. ${LINEAR_SOURCE_ENV.webhooks} wins when it is set.`,
      },
      team: {
        type: "string",
        maxLength: 200,
        title: "Team",
        description: "A team key or ID to poll. Leave empty for every team Paws is delegated in.",
      },
      appUserId: {
        type: "string",
        maxLength: 200,
        title: "App user ID",
        description: "Only when Linear's viewer must match a known app user.",
      },
    },
    additionalProperties: false,
  },
});

export type LinearSourceSettings = {
  clientId: string | null;
  clientSecret: string | null;
  client: "environment" | "settings" | "unset";
  /* Security: Set when the client id and secret come from different places. */
  clientError: string | null;
  webhookSecret: string | null;
  webhook: "environment" | "settings" | "unset";
  webhooks: boolean;
  team: string | null;
  appUserId: string | null;
  organizationId: string | null;
};

export function linearSourceSettings(config: unknown, env: EnvSource): LinearSourceSettings {
  const saved = isRecord(config) ? config : {};
  const fromEnv = (name: string) => env[name]?.trim() || null;
  const fromSaved = (name: string) => {
    const value = saved[name];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };
  const envId = fromEnv(LINEAR_SOURCE_ENV.clientId);
  const envSecret = fromEnv(LINEAR_SOURCE_ENV.clientSecret);
  const savedId = fromSaved("clientId");
  const savedSecret = fromSaved("clientSecret");
  let client: Pick<LinearSourceSettings, "clientId" | "clientSecret" | "client" | "clientError">;
  if (envId !== null && envSecret !== null)
    client = { clientId: envId, clientSecret: envSecret, client: "environment", clientError: null };
  else if (envId !== null || envSecret !== null) {
    const [set, other] =
      envId !== null
        ? [LINEAR_SOURCE_ENV.clientId, "client secret"]
        : [LINEAR_SOURCE_ENV.clientSecret, "client id"];
    const stored = savedId !== null || savedSecret !== null;
    client = {
      clientId: null,
      clientSecret: null,
      client: "unset",
      clientError: `The Linear client id and secret must come from one source: ${set} is set in the environment, but the ${other} ${stored ? "comes from Settings" : "is not set"}. Set ${LINEAR_SOURCE_ENV.clientId} and ${LINEAR_SOURCE_ENV.clientSecret} together, or remove ${set} to use Settings.`,
    };
  } else if (savedId !== null && savedSecret !== null)
    client = {
      clientId: savedId,
      clientSecret: savedSecret,
      client: "settings",
      clientError: null,
    };
  else client = { clientId: null, clientSecret: null, client: "unset", clientError: null };
  const envWebhook = fromEnv(LINEAR_SOURCE_ENV.webhookSecret);
  const savedWebhook = fromSaved("webhookSecret");
  const webhooksFlag = env[LINEAR_SOURCE_ENV.webhooks];
  return {
    ...client,
    webhookSecret: envWebhook ?? savedWebhook,
    webhook: envWebhook !== null ? "environment" : savedWebhook !== null ? "settings" : "unset",
    webhooks:
      webhooksFlag !== undefined && webhooksFlag !== ""
        ? webhooksFlag === "1" || webhooksFlag === "true"
        : saved["webhooks"] === true,
    team: LINEAR_SOURCE_ENV.team.map(fromEnv).find((value) => value !== null) ?? fromSaved("team"),
    appUserId: fromEnv(LINEAR_SOURCE_ENV.appUserId) ?? fromSaved("appUserId"),
    organizationId: fromEnv(LINEAR_SOURCE_ENV.organizationId),
  };
}

/* Invariant: A Linear token that a workspace already had before it moved to the plugin. */
export type LinearAdoptedConnection = {
  token: StoredLinearToken;
  clientId: string | null;
};

export type LinearSourceInstall = {
  workspaceId: string;
  instance: string;
  organizationId: string | null;
  connection(): Promise<IssueProviderConnection>;
  projectIssues: ReturnType<typeof createLinearProjectIssues>;
  startSession(
    target: LinearSessionTarget,
    url: string,
    signal: AbortSignal | undefined,
    authorize: (organizationId: string) => Promise<void>,
    receive: (session: CreatedLinearSession) => Promise<boolean>,
  ): Promise<StartedLinearSession>;
  member(
    linearUserId: string,
    signal?: AbortSignal,
    options?: { fresh?: boolean },
  ): Promise<LinearMemberIdentity>;
  teams(signal?: AbortSignal): Promise<{ id: string; name: string; key: string }[]>;
  team(teamId: string, signal?: AbortSignal): Promise<boolean>;
};

export type LinearSourceOptions = {
  signIn?: IssueSourceSignIn;
  issueHistory?: IssueHistory;
  handledStart?: (instance: string, issueId: string, eventId: string) => Promise<boolean>;
  env?: EnvSource;
  fetch?: FetchLike;
  /* Why: The Linear token of a workspace that connected Linear before the plugin existed. Connecting the install adopts it, so the workspace keeps its connection with no new Linear sign-in. */
  adopt?: (workspaceId: string) => Promise<LinearAdoptedConnection | null>;
  wait?: (ms: number) => Promise<void>;
  /* Why: The built-in Linear path's token, for a workspace that connected before the plugin. While the old path is kept as a way back, both paths use this one token, so a refresh by one never leaves the other with a refresh token Linear already rotated. No new sign-in is needed. An install that signed in to Linear itself uses its own token from then on. */
  sharedAuth?: (workspaceId: string) => LinearAuth | null;
  /* Security: The OAuth client the setup link or Settings saved, for an install with none of its own. */
  sharedClient?: () => Promise<{ clientId: string | null; clientSecret: string | null }>;
  /* Security: The webhook secret the setup link or the old path saved, for an install with none of its own. */
  sharedWebhookSecret?: () => Promise<string | null>;
  webhookConfigs?: (workspaceId?: string) => Promise<ReadonlyMap<string, unknown>>;
  mirror?: Pick<LinearSessionMirrorOptions, "activityDetail" | "mirrorQuestions" | "sessionUrl">;
};

export type LinearSource = IssueSource & {
  install(workspaceId: string): LinearSourceInstall | null;
  webhookSecrets(): Promise<string[]>;
  signedIn(
    signIn: Readonly<{
      workspaceId: string;
      userId: string;
      linearUserId: string;
      organizationId: string;
    }>,
  ): Promise<boolean>;
};

/* Security: An install's OAuth client: the environment, then its own settings, then the client the setup link or Settings saved. */
export async function linearClientSettings(
  config: unknown,
  env: EnvSource,
  shared?: () => Promise<{ clientId: string | null; clientSecret: string | null }>,
): Promise<LinearSourceSettings> {
  const settings = linearSourceSettings(config, env);
  if (settings.client !== "unset" || settings.clientError !== null) return settings;
  const saved = await shared?.();
  if (!saved?.clientId || !saved.clientSecret) return settings;
  const { clientId, clientSecret } = saved;
  return { ...settings, clientId, clientSecret, client: "settings" };
}

export function isLinearSource(source: IssueSource): source is LinearSource {
  return (
    source.definition.name === LINEAR_PROVIDER &&
    typeof (source as Partial<LinearSource>).signedIn === "function"
  );
}

const TOKEN = "token";
const PKCE = "pkce";
const INSTALLATION = "installation";
const RECONNECT = "reconnect";
/* Invariant: Set once the install signed in to Linear itself, so it never goes back to the shared token. */
const OWN_TOKEN = "own-token";
const WEBHOOK_SESSION = "webhook-session-at";
const WEBHOOK_MISSED = "webhook-missed-at";
const WEBHOOK_SEEN = "webhook-session";
const REFRESH_LOCK = "token-refresh";
const REFRESH_LOCK_MS = 30_000;
const REFRESH_SKEW_MS = 60_000;
const BOOTSTRAP_LIFETIME_MS = 23 * 60 * 60 * 1000;
const WEBHOOK_GRACE_MS = 2 * 60_000;
const REVOKE_URL = "https://api.linear.app/oauth/revoke";

const INSTALLATION_QUERY = `query PawsSourceInstallation {
  viewer { id app organization { id name } }
}`;
const VIEWER_QUERY = `query PawsSourceViewer { viewer { id app } }`;
const TEAM_QUERY = `query PawsSourceTeam($id: String!) { team(id: $id) { id key } }`;
const COMMENT_THREAD_QUERY = `query PawsSourceCommentThread($id: String!) { viewer { id } comment(id: $id) { id user { id } agentSession { id } } }`;
const USER_QUERY = `query PawsSourceUser($id: String!) { user(id: $id) { id name email active app } }`;

const FIX = {
  client:
    "Set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET together in the service environment, or remove both and save the client in the Linear settings on the Integrations page.",
  linear: "Disconnect Linear on the Integrations page and connect it again.",
  team: "Check the Linear team setting, LINEAR_TEAM or LINEAR_TEAM_ID, or clear them to poll every team.",
  webhook:
    "Set LINEAR_WEBHOOK_SECRET to the Linear webhook signing secret, or save it in the Linear settings on the Integrations page.",
  delivery:
    "In Linear, open Settings > API > Applications > Paws, re-enable its webhook at the address the Integrations page shows, and check its recent deliveries.",
} as const;

type StoredToken = StoredLinearToken & { clientId: string | null };

export type Installation = {
  organizationId: string;
  organizationName: string;
  appUserId: string;
};

function tokenOf(text: string | null): StoredToken | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed["accessToken"] !== "string") return null;
    const refreshToken = parsed["refreshToken"];
    const expiresAtMs = parsed["expiresAtMs"];
    const scope = parsed["scope"];
    const clientId = parsed["clientId"];
    return {
      accessToken: parsed["accessToken"],
      refreshToken: typeof refreshToken === "string" && refreshToken !== "" ? refreshToken : null,
      expiresAtMs:
        typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) ? expiresAtMs : 0,
      scope: typeof scope === "string" ? scope : null,
      actor: LINEAR_ACTOR,
      clientId: typeof clientId === "string" && clientId !== "" ? clientId : null,
    };
  } catch {
    return null;
  }
}

function installationOf(value: JsonValue | null): Installation | null {
  if (!isRecord(value)) return null;
  const organizationId = readString(value, "organizationId");
  const organizationName = readString(value, "organizationName");
  const appUserId = readString(value, "appUserId");
  return organizationId && organizationName !== null && appUserId
    ? { organizationId, organizationName, appUserId }
    : null;
}

/* Invariant: The install's state names the moved token, client and app installation use, so the old Linear credential can move into an install. `adopted` marks the install the old credential moved into. */
export const LINEAR_INSTALL_STATE = {
  token: TOKEN,
  ownToken: OWN_TOKEN,
  installation: INSTALLATION,
  reconnect: RECONNECT,
  adopted: "adopted-credential",
} as const;

/* Security: The app installation behind a token, from one viewer and organization read. */
export async function readLinearInstallation(client: LinearClient): Promise<Installation> {
  const data = await client.query(INSTALLATION_QUERY, undefined, {
    signal: AbortSignal.timeout(15_000),
  });
  const viewer = isRecord(data) && isRecord(data["viewer"]) ? data["viewer"] : null;
  const organization =
    viewer !== null && isRecord(viewer["organization"]) ? viewer["organization"] : null;
  const appUserId = viewer === null ? null : readString(viewer, "id");
  const organizationId = organization === null ? null : readString(organization, "id");
  const organizationName = organization === null ? null : readString(organization, "name");
  if (viewer?.["app"] !== true || !appUserId || !organizationId)
    throw new Error("Linear did not confirm a Paws app installation for this token.");
  return { organizationId, organizationName: organizationName ?? "", appUserId };
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function refused(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause)
    if (current instanceof LinearHttpError && (current.status === 400 || current.status === 401))
      return true;
  return false;
}

/* Security: The Linear token an install owns, refreshed under the install's refresh lock so only one Paws process spends a refresh token Linear then rotates. */
export function createLinearInstallAuth(input: {
  state: IssueSourceState;
  now: () => number;
  client: () => Promise<{ clientId: string | null; clientSecret: string | null }>;
  fetch?: FetchLike;
  wait?: (ms: number) => Promise<void>;
}): LinearAuth {
  const { state, now } = input;
  const fetchImpl = input.fetch ?? fetch;
  const wait = input.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let held: StoredToken | null = null;
  let pending: Promise<string> | null = null;
  const fresh = (token: StoredToken | null) =>
    token !== null && token.expiresAtMs - REFRESH_SKEW_MS > now();
  const read = async () => tokenOf(await state.secret(TOKEN));

  async function reconnect(reason: string): Promise<never> {
    held = null;
    await state.set(RECONNECT, { reason });
    throw new LinearReconnectError(reason);
  }

  async function assertAuthorized() {
    const flagged = await state.get(RECONNECT);
    if (isRecord(flagged) && typeof flagged["reason"] === "string")
      throw new LinearReconnectError(flagged["reason"]);
  }

  async function refreshOnce(): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await assertAuthorized();
      const current = await read();
      if (current === null) throw new LinearReconnectError("Linear is not connected.");
      if (fresh(current) && current.accessToken !== held?.accessToken) {
        held = current;
        return current.accessToken;
      }
      if (current.refreshToken === null)
        return reconnect("The Linear token expired and no refresh token is stored.");
      const lock = await state.spend(REFRESH_LOCK, { limit: 1, windowMs: REFRESH_LOCK_MS });
      if (!lock.ok) {
        await wait(Math.min(Math.max(lock.retryAtMs - now(), 0), REFRESH_LOCK_MS));
        continue;
      }
      const latest = await read();
      if (latest !== null && latest.accessToken !== current.accessToken && fresh(latest)) {
        held = latest;
        return latest.accessToken;
      }
      const settings = await input.client();
      let next: StoredLinearToken;
      try {
        next = await refreshLinearToken({
          refreshToken: current.refreshToken,
          clientId: settings.clientId,
          clientSecret: settings.clientSecret,
          fetch: fetchImpl,
          now: now(),
        });
      } catch (error) {
        if (refused(error))
          return reconnect(
            `Linear refused the token refresh (HTTP ${(error as LinearHttpError).status}). Disconnect and connect Linear again.`,
          );
        throw error;
      }
      if (next.refreshToken === null)
        return reconnect("Linear's refresh response had no refresh token.");
      const saved: StoredToken = { ...next, clientId: current.clientId ?? settings.clientId };
      const replaced = await read();
      // Invariant: A reconnect that saved a new grant during this refresh wins over the refreshed old grant.
      if (replaced !== null && replaced.accessToken !== current.accessToken) {
        held = replaced;
        return replaced.accessToken;
      }
      await state.setSecret(TOKEN, JSON.stringify(saved));
      held = saved;
      return saved.accessToken;
    }
    throw new Error("Another Paws process is still refreshing the Linear token.");
  }

  function refresh(): Promise<string> {
    pending ??= refreshOnce().finally(() => {
      pending = null;
    });
    return pending;
  }

  return {
    assertAuthorized,
    async hasToken() {
      return (await read()) !== null;
    },
    async ensureFresh() {
      if (fresh(held)) return held!.accessToken;
      await assertAuthorized();
      const current = await read();
      if (current === null) throw new LinearReconnectError("Linear is not connected.");
      if (fresh(current)) {
        held = current;
        return current.accessToken;
      }
      if (current.refreshToken === null) {
        if (current.expiresAtMs > now()) return current.accessToken;
        return reconnect("The Linear token expired and no refresh token is stored.");
      }
      return refresh();
    },
    async forceRefresh() {
      const stale = held;
      held = null;
      const current = await read();
      if (stale !== null && current !== null && fresh(current))
        if (current.accessToken !== stale.accessToken) {
          held = current;
          return current.accessToken;
        }
      if (current !== null) held = { ...current, expiresAtMs: 0 };
      return refresh();
    },
  };
}

/* Security: Linear as a source plugin. It connects a workspace through the source connect flow: the Linear app install with actor=app and PKCE, or the token the workspace already had. The token, its refresh and the OAuth client stay inside the install; the client and webhook secret are the plugin's settings, so saving new ones rotates them, and the Linear environment variables win over them. Paws registers no Linear source yet: Linear still runs on its built-in path. */
export function createLinearSource(options: LinearSourceOptions = {}): LinearSource {
  const env = options.env ?? {};
  const fetchImpl = options.fetch ?? fetch;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const installs = new Map<string, LinearSourceInstall & { context: IssueSourceContext }>();
  const settingsOf = (context: IssueSourceContext) => linearSourceSettings(context.config, env);
  const clientSettingsOf = (context: IssueSourceContext) =>
    linearClientSettings(context.config, env, options.sharedClient);

  async function webhookSecretOf(
    context: IssueSourceContext,
    batch?: ReadonlyMap<string, unknown>,
    fallback = options.sharedWebhookSecret,
  ): Promise<string | null> {
    // Security: A different web process can rotate the secret or disconnect this installation.
    const current = batch ?? (await options.webhookConfigs?.(context.install.workspaceId));
    if (current && !current.has(context.install.id)) return null;
    const settings = current
      ? linearSourceSettings(current.get(context.install.id), env)
      : settingsOf(context);
    return settings.webhookSecret ?? (await fallback?.()) ?? null;
  }

  async function sharedOf(context: IssueSourceContext): Promise<LinearAuth | null> {
    const shared = options.sharedAuth?.(context.install.workspaceId) ?? null;
    if (shared === null || (await context.state.get(OWN_TOKEN)) === true) return null;
    return (await shared.hasToken()) ? shared : null;
  }

  function authOf(context: IssueSourceContext): LinearAuth {
    const own = ownAuthOf(context);
    const auth = async () => (await sharedOf(context)) ?? own;
    return {
      hasToken: async () => (await auth()).hasToken(),
      assertAuthorized: async () => (await auth()).assertAuthorized?.(),
      ensureFresh: async () => (await auth()).ensureFresh(),
      forceRefresh: async () => (await auth()).forceRefresh(),
    };
  }

  function ownAuthOf(context: IssueSourceContext): LinearAuth {
    return createLinearInstallAuth({
      state: context.state,
      now: () => context.now(),
      client: () => clientSettingsOf(context),
      fetch: fetchImpl,
      wait,
    });
  }

  function clientOf(context: IssueSourceContext): LinearClient {
    return createLinearClient({ auth: authOf(context), fetch: fetchImpl });
  }

  async function verify(context: IssueSourceContext, token: StoredToken) {
    await context.state.setSecret(TOKEN, JSON.stringify(token));
    await context.state.set(OWN_TOKEN, true);
    return confirm(context);
  }

  async function confirm(context: IssueSourceContext) {
    await context.state.delete(RECONNECT);
    const installation = await readLinearInstallation(clientOf(context));
    const { organizationId, appUserId } = installation;
    const appUser = settingsOf(context).appUserId;
    if (appUser !== null && appUser !== appUserId)
      throw new Error("The Linear app user does not match LINEAR_APP_USER_ID.");
    const only = settingsOf(context).organizationId;
    if (only !== null && only !== organizationId)
      throw new Error(
        `This Paws only connects to the Linear workspace in ${LINEAR_SOURCE_ENV.organizationId}. Sign in to that workspace and connect again.`,
      );
    await context.state.set(INSTALLATION, installation);
    return {
      account: { id: organizationId, name: installation.organizationName || null },
    } satisfies IssueSourceConnected;
  }

  async function connection(context: IssueSourceContext): Promise<IssueProviderConnection> {
    const shared = await sharedOf(context);
    const token = shared === null ? tokenOf(await context.state.secret(TOKEN)) : null;
    if (shared === null && token === null)
      return { connected: false, reason: "Linear is not connected." };
    const flagged = await context.state.get(RECONNECT);
    if (isRecord(flagged) && typeof flagged["reason"] === "string")
      return { connected: false, reason: flagged["reason"] };
    const settings = await clientSettingsOf(context);
    if (settings.clientError !== null) return { connected: false, reason: settings.clientError };
    if (
      token !== null &&
      token.clientId !== null &&
      settings.clientId !== null &&
      token.clientId !== settings.clientId
    )
      return {
        connected: false,
        reason:
          "The Linear OAuth client changed since Linear was connected. Disconnect and connect Linear again.",
      };
    return { connected: true };
  }

  async function health(
    context: IssueSourceContext,
    client: LinearClient,
  ): Promise<IssueProviderHealthRow[]> {
    const settings = await clientSettingsOf(context);
    const row = (id: string, ok: boolean, detail: string, fix?: string): IssueProviderHealthRow =>
      ok || fix === undefined ? { id, label: id, ok, detail } : { id, label: id, ok, detail, fix };
    const rows: IssueProviderHealthRow[] = [
      settings.clientError !== null
        ? row("linear-client", false, settings.clientError, FIX.client)
        : settings.client === "unset"
          ? row("linear-client", false, "no Linear OAuth client", FIX.client)
          : row("linear-client", true, `OAuth client from ${settings.client}`),
    ];
    const link = await connection(context);
    let reachable = false;
    if (!link.connected) rows.push(row("linear", false, link.reason, FIX.linear));
    else
      try {
        const data = await client.query(VIEWER_QUERY, undefined, {
          signal: AbortSignal.timeout(10_000),
        });
        const viewer = isRecord(data) && isRecord(data["viewer"]) ? data["viewer"] : null;
        const id = viewer === null ? null : readString(viewer, "id");
        reachable = true;
        if (settings.appUserId !== null && id !== settings.appUserId)
          rows.push(
            row("linear", false, "viewer id does not match LINEAR_APP_USER_ID", FIX.linear),
          );
        else rows.push(row("linear", true, `viewer ${id ?? "viewer"}`));
      } catch (error) {
        rows.push(row("linear", false, messageOf(error), FIX.linear));
      }
    const installation = installationOf(await context.state.get(INSTALLATION));
    rows.push(
      installation === null
        ? row("linear-workspace", false, "no Linear organization is recorded", FIX.linear)
        : row(
            "linear-workspace",
            true,
            installation.organizationName || installation.organizationId,
          ),
    );
    if (settings.team === null)
      rows.push(row("linear-team", true, "all teams Paws is delegated in"));
    else if (!reachable)
      rows.push(row("linear-team", false, "Linear could not be reached", FIX.team));
    else
      try {
        const data = await client.query(
          TEAM_QUERY,
          { id: settings.team },
          { signal: AbortSignal.timeout(10_000) },
        );
        const found = isRecord(data) && isRecord(data["team"]);
        rows.push(
          found
            ? row("linear-team", true, settings.team)
            : row("linear-team", false, "team was not found", FIX.team),
        );
      } catch (error) {
        rows.push(row("linear-team", false, messageOf(error), FIX.team));
      }
    if (settings.webhooks) {
      rows.push(
        (await webhookSecretOf(context)) === null
          ? row("linear-webhook", false, "LINEAR_WEBHOOK_SECRET is empty", FIX.webhook)
          : row(
              "linear-webhook",
              true,
              `secret configured (${settings.webhook === "unset" ? "settings" : settings.webhook})`,
            ),
      );
      const session = await context.state.get(WEBHOOK_SESSION);
      const missed = await context.state.get(WEBHOOK_MISSED);
      rows.push(
        typeof missed === "number" && missed > (typeof session === "number" ? session : -Infinity)
          ? row(
              "linear-webhook-delivery",
              false,
              "Linear session webhooks aren't arriving; Paws is polling every minute",
              FIX.delivery,
            )
          : row("linear-webhook-delivery", true, "no sign Linear disabled the webhook"),
      );
    }
    return rows;
  }

  const mirrors = new WeakMap<IssueSourceContext, LinearSessionMirror>();
  function mirrorOf(context: IssueSourceContext): LinearSessionMirror {
    const client = clientOf(context);
    const made =
      mirrors.get(context) ??
      createLinearSessionMirror({
        ...options.mirror,
        instance: context.install.instance,
        sessions: createLinearTracker(client),
        sessionThread: async (commentId) => {
          const data = await client.query(
            COMMENT_THREAD_QUERY,
            { id: commentId },
            { signal: AbortSignal.timeout(10_000) },
          );
          const root = isRecord(data) ? data : {};
          const comment = isRecord(root["comment"]) ? root["comment"] : null;
          const viewer = isRecord(root["viewer"]) ? readString(root["viewer"], "id") : null;
          const author =
            comment !== null && isRecord(comment["user"])
              ? readString(comment["user"], "id")
              : null;
          return isRecord(comment?.["agentSession"]) || (author !== null && author === viewer);
        },
        state: context.state,
        settings: async () => linearMirrorSettings(context.config),
        now: context.now,
      });
    mirrors.set(context, made);
    return made;
  }

  function providerOf(context: IssueSourceContext): IssueProvider {
    const { install, state } = context;
    const settings = settingsOf(context);
    const client = clientOf(context);
    const memberships = cacheLinearMemberships(createLinearMembershipReads(client), context.now);
    const access = createLinearAccessReads(
      client,
      async () => (await clientSettingsOf(context)).clientId,
    );
    const appUserId = async () => {
      await organization();
      return installationOf(await state.get(INSTALLATION))?.appUserId ?? settings.appUserId;
    };
    const delegated = createLinearIssueDelegation(client);
    const pollSource = createIntakePollSource(client, {
      teamId: settings.team,
      appUserId: settings.appUserId,
    });
    const tracker = createLinearTracker(client);
    const assignments = assignmentStarts({
      context,
      poll: pollSource,
      history: options.issueHistory,
      handled: options.handledStart,
      mirror: mirrorOf(context),
      create: (issueId) =>
        tracker.createSessionOnIssue({ issueId }, { signal: AbortSignal.timeout(10_000) }),
    });
    const base = createLinearIssueProvider({
      deferSessionStart: true,
      instance: install.instance,
      tracker,
      webhookSecret: () => webhookSecretOf(context),
      pollSource,
      connection: () => connection(context),
      mirror: mirrorOf(context),
      appUserId,
      users: async (linearUserId) => {
        const data = await client.query(
          USER_QUERY,
          { id: linearUserId },
          { signal: AbortSignal.timeout(10_000) },
        );
        const user = isRecord(data) && isRecord(data["user"]) ? data["user"] : null;
        if (user === null || user["active"] !== true || user["app"] === true) return null;
        const id = readString(user, "id");
        return id ? { id, name: readString(user, "name"), email: readString(user, "email") } : null;
      },
      now: context.now,
    });

    let organizationId: string | null = null;
    const organization = async () => {
      organizationId ??= installationOf(await state.get(INSTALLATION))?.organizationId ?? null;
      if (organizationId === null && (await sharedOf(context)) !== null)
        try {
          organizationId = (await confirm(context)).account.id;
        } catch (error) {
          journalCaught(error, "linearSource.provider.confirm", null);
        }
      return organizationId;
    };
    installs.set(install.workspaceId, {
      context,
      workspaceId: install.workspaceId,
      instance: install.instance,
      get organizationId() {
        return organizationId;
      },
      connection: () => connection(context),
      projectIssues: createLinearProjectIssues(client),
      async startSession(target, url, signal, authorize, receive) {
        await organization();
        const app = installationOf(await state.get(INSTALLATION));
        if (!app) throw new Error("Linear is not connected.");
        const auth = authOf(context);
        return createSessionStarter({
          client: createLinearClient({
            fetch: fetchImpl,
            auth: {
              ...auth,
              async assertAuthorized() {
                await auth.assertAuthorized?.();
                await authorize(app.organizationId);
              },
            },
          }),
          appUserId: app.appUserId,
          organizationId: app.organizationId,
          async receive(session) {
            if (!(await receive(session))) return;
            await mirrorOf(context).delegated(
              {
                linearSessionId: session.sessionId,
                issueId: session.issueId,
                createdAtMs: session.createdAtMs,
              },
              { signal },
            );
          },
        })(target, url, signal);
      },
      async member(linearUserId, signal, check) {
        const id = await organization();
        if (id === null) throw new Error("Linear is not connected.");
        return memberships.member(id, linearUserId, signal, check);
      },
      teams: async (signal) => (await access.teams?.({ signal })) ?? [],
      team: (teamId, signal) => access.team(teamId, { signal }),
    });
    void organization().catch((error: unknown) =>
      journalCaught(error, "linearSource.provider.organization", null),
    );

    async function administration(
      raw: string,
      deliveryId: string,
      receivedAtMs: number,
      starts: IssueProviderEvent[],
    ): Promise<IssueConnectionChange[]> {
      const accepted = parseAgentEvent(raw, deliveryId, receivedAtMs);
      if (accepted === null) return [];
      const own = await organization();
      const notice = (change: Partial<IssueConnectionChange>): IssueConnectionChange => ({
        instance: install.instance,
        eventId: deliveryId,
        change: "access_changed",
        occurredAtMs: receivedAtMs,
        ...change,
      });
      const member = memberships.invalidate(accepted);
      if (member?.linearUserId != null && member.organizationId === own) return [notice({})];
      const admin = parseLinearAdministration(accepted);
      if (admin === null || admin.organizationId !== own) return [];
      const { clientId } = await clientSettingsOf(context);
      if (clientId !== null && admin.oauthClientId !== clientId) return [];
      const { change } = linearConnectionChangedEvent(admin);
      const occurredAtMs = admin.createdAtMs;
      if (admin.kind === "notification") {
        if (admin.action === "issueAssignedToYou")
          starts.push(...(await assignments.events(admin, await appUserId())));
        return [
          notice({
            change,
            occurredAtMs,
            eventId: `notification:${admin.notificationId}`,
            externalId: admin.issueId,
          }),
        ];
      }
      memberships.forget();
      if (admin.kind === "revoked")
        await state.set(RECONNECT, {
          reason: "Linear app access was revoked. Disconnect and connect Linear again.",
        });
      return [notice({ change, occurredAtMs })];
    }

    return {
      ...base,
      async prepareStart(issueId, eventId, at) {
        if (!assignments.matches(issueId, eventId, at)) return true;
        const viewer = await appUserId();
        return !!viewer && assignments.prepare(issueId, eventId, at, viewer);
      },
      async startAllowed(issueId, { eventId, occurredAtMs, finalAttempt }) {
        const sessionId = /^session:(.+):created$/.exec(eventId)?.[1];
        const assigned = assignments.matches(issueId, eventId, occurredAtMs);
        if (!sessionId && !assigned) return false;
        if (sessionId && (await assignments.reserved(issueId, sessionId))) return false;
        const viewer = await appUserId();
        if (!viewer) throw new Error("Linear app identity is unavailable.");
        const observed = await delegated(issueId, viewer, AbortSignal.timeout(10_000)).catch(
          (error: unknown) => {
            if (!finalAttempt || assigned) throw error;
            // Why: Match the built-in fallback only after the intake retry budget is exhausted.
            journalCaught(error, "linearSource.startAllowed", null);
            return null;
          },
        );
        if (!sessionId) return observed === true;
        if (observed === false) return false;
        const mirror = mirrorOf(context);
        await mirror.delegated({ linearSessionId: sessionId, issueId, createdAtMs: occurredAtMs });
        if (observed) await mirror.observeDelegate(issueId, occurredAtMs);
        return true;
      },
      canReadTeam: (teamId, request) => access.team(teamId, request),
      files: {
        origin: "https://uploads.linear.app",
        download: createLinearFileTransfer({ client, auth: authOf(context), fetch: fetchImpl })
          .download,
      },
      async webhook(request) {
        const result = await base.webhook(request);
        if (!result.verified || result.deliveryId === null) return result;
        const starts: IssueProviderEvent[] = [];
        const connectionChanges = await administration(
          Buffer.from(request.body).toString("utf8"),
          result.deliveryId,
          request.receivedAtMs,
          starts,
        );
        if (connectionChanges.length > 0)
          return { ...result, connectionChanges, events: [...result.events, ...starts] };
        for (const event of result.events)
          if (event.event === "start_requested") {
            await state.set(WEBHOOK_SESSION, request.receivedAtMs);
            await state.mapId(WEBHOOK_SEEN, event.eventId, "seen");
          }
        return result;
      },
      async poll(cursor, requestOptions) {
        const result = await base.poll(cursor, requestOptions);
        if (settingsOf(context).webhooks)
          for (const event of result.events) {
            if (event.event !== "start_requested") continue;
            if (context.now() - event.occurredAtMs < WEBHOOK_GRACE_MS) continue;
            if ((await state.localId(WEBHOOK_SEEN, event.eventId)) !== null) continue;
            await state.set(WEBHOOK_MISSED, context.now());
          }
        return result;
      },
      health: () => health(context, client),
    };
  }

  // Invariant: A separate PKCE verifier per member flow, without sharing the app install's PKCE slot.
  async function memberGrant(context: IssueSourceContext, state: string) {
    const { clientId, clientSecret } = await clientSettingsOf(context);
    if (!clientId || !clientSecret) throw new Error("The Linear OAuth client is not set.");
    const codeVerifier = createHmac("sha256", clientSecret)
      .update("identify:" + state)
      .digest("base64url");
    return { clientId, clientSecret, codeVerifier };
  }

  const source: LinearSource = {
    definition: linearSourceDefinition,
    label: "Linear",
    ...(options.signIn ? { signIn: options.signIn } : {}),
    identify: {
      async start(context, { state, callbackUrl }) {
        const { clientId, codeVerifier } = await memberGrant(context, state);
        return {
          kind: "redirect",
          url: linearAuthorizeUrl({
            clientId,
            redirectUri: callbackUrl,
            state,
            actor: "user",
            scopes: "read",
            codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
          }),
        };
      },
      async callback(context, { query, state, callbackUrl }) {
        const code = query["code"];
        if (query["error"] !== undefined || !code || code.length > 4096)
          throw new Error("Linear sign-in was not completed.");
        const install = installationOf(await context.state.get(INSTALLATION));
        if (!install) throw new Error("Linear is not connected.");
        const signal = AbortSignal.timeout(15_000);
        const request: FetchLike = (url, init) =>
          fetchImpl(url, { ...init, signal, redirect: "error" });
        const { accessToken } = await exchangeLinearCode({
          ...(await memberGrant(context, state)),
          code,
          redirectUri: callbackUrl,
          fetch: request,
        });
        const client = createLinearClient({
          fetch: request,
          auth: {
            hasToken: async () => true,
            ensureFresh: async () => accessToken,
            async forceRefresh() {
              throw new Error("Linear sign-in was refused.");
            },
          },
        });
        const data = await client.query(
          `query PawsIdentifyMember { viewer { id active app organization { id } } }`,
        );
        const viewer = isRecord(data) && isRecord(data.viewer) ? data.viewer : null;
        const id = viewer && readString(viewer, "id");
        if (
          !id ||
          viewer?.active !== true ||
          viewer.app !== false ||
          !isRecord(viewer.organization) ||
          viewer.organization.id !== install.organizationId
        )
          throw new Error("Sign in as a member of the connected Linear workspace.");
        return id;
      },
    },

    async start(context, request) {
      const settings = await clientSettingsOf(context);
      if (settings.clientError !== null) throw new Error(settings.clientError);
      if ((await sharedOf(context)) !== null)
        try {
          return { kind: "connected", ...(await confirm(context)) };
        } catch (error) {
          if (!refused(error) && !(error instanceof LinearReconnectError)) throw error;
        }
      const adopted = await options.adopt?.(context.install.workspaceId);
      if (adopted != null)
        return {
          kind: "connected",
          ...(await verify(context, {
            ...adopted.token,
            actor: LINEAR_ACTOR,
            clientId: adopted.clientId ?? settings.clientId,
          })),
        };
      const accessToken = env[LINEAR_SOURCE_ENV.accessToken]?.trim() || null;
      if (accessToken !== null) {
        const refreshToken = env[LINEAR_SOURCE_ENV.refreshToken]?.trim() || null;
        return {
          kind: "connected",
          ...(await verify(context, {
            accessToken,
            refreshToken,
            expiresAtMs: refreshToken !== null ? 0 : context.now() + BOOTSTRAP_LIFETIME_MS,
            scope: LINEAR_APP_SCOPES,
            actor: LINEAR_ACTOR,
            clientId: settings.clientId,
          })),
        };
      }
      if (settings.clientId === null || settings.clientSecret === null)
        throw new Error(
          "Save the Linear OAuth client ID and secret first, or set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET.",
        );
      const verifier = randomBytes(32).toString("base64url");
      await context.state.setSecret(PKCE, verifier);
      return {
        kind: "redirect",
        url: linearAuthorizeUrl({
          clientId: settings.clientId,
          redirectUri: request.callbackUrl,
          state: request.state,
          codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
        }),
      };
    },

    async callback(context, callback) {
      const settings = await clientSettingsOf(context);
      const verifier = await context.state.secret(PKCE);
      await context.state.setSecret(PKCE, null);
      const code = callback.query["code"];
      if (callback.query["error"] !== undefined || typeof code !== "string" || code === "")
        throw new Error("The Linear app was not installed.");
      if (code.length > 4096) throw new Error("Linear sent an unreadable code.");
      if (settings.clientId === null || settings.clientSecret === null)
        throw new Error("The Linear OAuth client is not set.");
      const token = await exchangeLinearCode({
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        code,
        redirectUri: callback.callbackUrl,
        ...(verifier === null ? {} : { codeVerifier: verifier }),
        fetch: fetchImpl,
        now: context.now(),
      });
      return verify(context, { ...token, clientId: settings.clientId });
    },

    async disconnect(context) {
      installs.delete(context.install.workspaceId);
      const token = tokenOf(await context.state.secret(TOKEN));
      if (token === null) return;
      const response = await fetchImpl(REVOKE_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token.accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok && response.status !== 400 && response.status !== 401)
        throw new Error(`Linear did not revoke the token (HTTP ${response.status}).`);
    },

    provider: providerOf,
    sessionMirror: mirrorOf,

    install: (workspaceId) => installs.get(workspaceId) ?? null,

    async webhookSecrets() {
      if (!installs.size) return [];
      const current = await options.webhookConfigs?.();
      let shared: Promise<string | null> | undefined;
      const fallback = () => (shared ??= options.sharedWebhookSecret?.() ?? Promise.resolve(null));
      const secrets = await Promise.all(
        [...installs.values()].map(({ context }) => webhookSecretOf(context, current, fallback)),
      );
      return [...new Set(secrets.filter((secret) => secret !== null))];
    },

    async signedIn(signIn) {
      const current = installs.get(signIn.workspaceId);
      if (current === undefined || !signIn.linearUserId.trim()) return false;
      const installation = installationOf(await current.context.state.get(INSTALLATION));
      if (installation?.organizationId !== signIn.organizationId) return false;
      await current.context.identities.link(signIn.linearUserId, signIn.userId);
      return true;
    },
  };
  return source;
}
