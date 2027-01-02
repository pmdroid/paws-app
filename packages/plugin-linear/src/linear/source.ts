import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type IssueConnectionChange,
  type IssueProvider,
  type IssueProviderConnection,
  type IssueProviderEvent,
  type IssueProviderHealthRow,
  type IssueSource,
  type IssueSourceConnected,
  type IssueSourceContext,
  type IssueSourceState,
  type JsonValue,
} from "../../../../src/plugins/api";
import { createLinearAccessReads } from "./access";
import { parseLinearAdministration } from "./administration";
import { createIntakePollSource } from "./catchup";
import { createLinearClient, LinearHttpError, type LinearClient } from "./graphql";
import { createLinearFileTransfer } from "./files";
import { createSessionStarter } from "./start-session";
import { parseLinearSessionTarget } from "./session-target";
import { sessionCreatedKey } from "./events";
import { createLinearIssueDelegation } from "./issue-delegation";
import { assignmentStarts } from "./plugin-redelegation";
import { startedFromPawsKey } from "./redelegation";
import { createLinearIssueProvider, linkAccountKey, linkNoticeIds } from "./issue-provider";
import { readLinearMember } from "./membership";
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
import { LINEAR_PROVIDER, linearConnectionChangedEvent } from "./source-events";
import { createLinearProjectIssues } from "./project-issues";
import { createLinearTracker } from "./tracker";
import { parseAgentEvent, verifyLinearDelivery } from "./webhook";
import {
  createLinearSessionMirror,
  LINEAR_MIRROR_DETAILS,
  linearMirrorSettings,
  type LinearSessionMirror,
} from "./session-mirror";

export const LINEAR_SOURCE_ENV = {
  webhooks: "PAWS_WEBHOOKS",
  team: ["LINEAR_TEAM_ID", "LINEAR_TEAM"],
  appUserId: "LINEAR_APP_USER_ID",
  organizationId: "LINEAR_ORGANIZATION_ID",
  accessToken: "LINEAR_ACCESS_TOKEN",
  refreshToken: "LINEAR_REFRESH_TOKEN",
} as const;

const level = (value: (typeof LINEAR_MIRROR_DETAILS)[number], description: string) =>
  z.literal(value).meta({ title: value[0]!.toUpperCase() + value.slice(1), description });
const sessionEnd = (value: string, title: string) => z.literal(value).meta({ title });

/* Invariant: Paws reads these by name from any tracker that declares them. */
const sessionValues = {
  updates: z
    .union([
      level("quiet", "Questions, the pull request and the final result."),
      level("standard", "Also Closeout, CI, review and merge progress."),
      level("detailed", "Also the agent's own progress notes."),
    ])
    .default("standard")
    .meta({
      title: "Updates on issues you delegate",
      description:
        "How much Paws posts to the Linear session. A question shows on the issue in Paws at every level.",
      scope: "member",
      workspaceDefault: true,
    }),
  mirrorQuestions: z.boolean().default(true).meta({
    title: "Mirror questions to Linear",
    description:
      "Posts questions, reminders and answers given in Paws to the Linear session. A question can always be answered in Paws.",
  }),
  sessionDone: z
    .union([
      sessionEnd("flow", "When the whole flow is over"),
      sessionEnd("pull_request", "When the pull request opens"),
      sessionEnd("ci_green", "When CI is green"),
      sessionEnd("settled", "When CI is green and the pull request has been quiet"),
    ])
    .default("flow")
    .meta({
      title: "When Paws finishes the Linear session",
      description:
        "Linear notifies you when the session finishes. The whole flow is over after the merge and every step behind it. Paws keeps fixing review comments and CI either way.",
    }),
  sessionQuietMinutes: z.int().min(1).max(120).default(10).meta({
    title: "Quiet minutes",
    description:
      "How long the pull request has to be quiet, from 1 to 120 minutes. Counts only when the session waits for a quiet pull request.",
  }),
  /* Security: Paws reads the saved value itself and leaves the words out, so this plugin never gets them while it is off. */
  share_workflow_words: z.boolean().default(false).meta({
    title: "Share words from workflow files",
    description:
      "Shows step titles and lines from your workflow files in the Linear session. While this is off, Linear gets the words of Paws and of its plugins.",
  }),
};
const values = z.strictObject({
  clientId: z.string().max(4096).regex(/^\S*$/).optional().meta({
    title: "OAuth client ID",
    description: "In Linear, create an OAuth application with the callback URL from this page.",
  }),
  webhooks: z
    .boolean()
    .default(false)
    .meta({
      title: "Take webhooks",
      description: `Off: Paws polls Linear and checks no webhook. ${LINEAR_SOURCE_ENV.webhooks} wins when it is set.`,
    }),
  team: z.string().max(200).optional().meta({
    title: "Team",
    description: "A team key or ID to poll. Leave empty for every team Paws is delegated in.",
  }),
  appUserId: z.string().max(200).optional().meta({
    title: "App user ID",
    description: "Only when Linear's viewer must match a known app user.",
  }),
  ...sessionValues,
});
const secrets = z.strictObject({
  clientSecret: z.string().meta({
    title: "OAuth client secret",
    description: "From the same OAuth application in Linear.",
    credentialKind: "linear-client-secret",
  }),
  webhookSecret: z.string().meta({
    title: "Webhook signing secret",
    description:
      "Switch on webhooks in the same application, enter the webhook URL from this page and copy its signing secret.",
    credentialKind: "linear-webhook-secret",
  }),
});

export const linearSourceDefinition = definePlugin({
  kind: "issue-provider",
  name: LINEAR_PROVIDER,
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  hosts: ["linear.app"],
  settings: pluginSettings({
    schemaVersion: 1,
    scope: "workspace",
    values,
    secrets,
    actions: [
      { id: "connect", label: "Connect", kind: "connect", when: "disconnected" },
      { id: "check", label: "Check", kind: "check", when: "connected" },
      {
        id: "disconnect",
        label: "Disconnect",
        kind: "run",
        when: "connected",
        confirm:
          "Paws stops taking work from Linear and forgets which accounts are linked. The settings stay.",
      },
      {
        id: "link",
        label: "Link your account",
        kind: "connect",
        scope: "member",
        when: "disconnected",
      },
      {
        id: "unlink",
        label: "Unlink your account",
        kind: "run",
        scope: "member",
        when: "connected",
      },
    ],
    links: [
      {
        label: "Create an OAuth application in Linear",
        url: "https://linear.app/settings/api/applications/new",
      },
    ],
    copy: [
      { id: "callback-url", label: "Callback URL" },
      { id: "webhook-url", label: "Webhook URL" },
    ],
  }),
});

export type LinearSourceSettings = {
  clientId: string | null;
  clientSecret: string | null;
  client: "settings" | "unset";
  webhookSecret: string | null;
  webhook: "settings" | "unset";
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
  const clientId = fromSaved("clientId");
  const clientSecret = fromSaved("clientSecret");
  const webhookSecret = fromSaved("webhookSecret");
  const webhooksFlag = env[LINEAR_SOURCE_ENV.webhooks];
  return {
    clientId,
    clientSecret,
    client: clientId && clientSecret ? "settings" : "unset",
    webhookSecret,
    webhook: webhookSecret ? "settings" : "unset",
    webhooks:
      webhooksFlag !== undefined && webhooksFlag !== ""
        ? webhooksFlag === "1" || webhooksFlag === "true"
        : saved["webhooks"] === true,
    team: LINEAR_SOURCE_ENV.team.map(fromEnv).find((value) => value !== null) ?? fromSaved("team"),
    appUserId: fromEnv(LINEAR_SOURCE_ENV.appUserId) ?? fromSaved("appUserId"),
    organizationId: fromEnv(LINEAR_SOURCE_ENV.organizationId),
  };
}

export type LinearSourceOptions = {
  env?: EnvSource;
  fetch?: FetchLike;
  wait?: (ms: number) => Promise<void>;
};

const TOKEN = "token";
const PKCE = "pkce";
const INSTALLATION = "installation";
const RECONNECT = "reconnect";
const WEBHOOK_SESSION = "webhook-session-at";
const WEBHOOK_MISSED = "webhook-missed-at";
const WEBHOOK_SEEN = "webhook-session";
const WEBHOOK_SILENCE_MS = 60 * 60_000;
const REFRESH_LOCK = "token-refresh";
const REFRESH_LOCK_MS = 30_000;
const REFRESH_POLL_MS = 1_000;
const REFRESH_ATTEMPTS = (3 * REFRESH_LOCK_MS) / REFRESH_POLL_MS;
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
  client: "Save the Linear OAuth client ID and secret under Workspace › Plugins › Linear.",
  linear: "Disconnect Linear under Workspace › Plugins › Linear and connect it again.",
  scopes:
    "Disconnect Linear under Workspace › Plugins › Linear and connect it again, and accept every permission Linear asks for.",
  team: "Check the Linear team setting, LINEAR_TEAM or LINEAR_TEAM_ID, or clear them to poll every team.",
  webhook: "Save the Linear webhook signing secret under Workspace › Plugins › Linear.",
  delivery:
    "In Linear, open Settings > API > Applications > Paws, re-enable its webhook at the address that Workspace › Plugins › Linear shows, and check its recent deliveries.",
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

const LABELS = {
  linear: "Linear",
  "linear-client": "OAuth client",
  "linear-scopes": "Granted scopes",
  "linear-workspace": "Linear workspace",
  "linear-team": "Linear team",
  "linear-webhook": "Webhook signing secret",
  "linear-webhook-delivery": "Webhook deliveries",
};

/* Why: Paws asks for these scopes when it connects. A token without one of them fails later, on
 * the first issue that needs it, so the check names the missing scope now.
 */
function scopeRow(token: Pick<StoredLinearToken, "scope"> | null): IssueProviderHealthRow | null {
  if (token === null) return null;
  const wanted = LINEAR_APP_SCOPES.split(",");
  if (token.scope === null)
    return {
      id: "linear-scopes",
      label: LABELS["linear-scopes"],
      ok: true,
      level: "note",
      detail: "Linear didn't say which scopes it granted",
    };
  const granted = new Set(token.scope.split(/[\s,]+/).filter(Boolean));
  const missing = wanted.filter((scope) => !granted.has(scope));
  return missing.length === 0
    ? { id: "linear-scopes", label: LABELS["linear-scopes"], ok: true, detail: wanted.join(", ") }
    : {
        id: "linear-scopes",
        label: LABELS["linear-scopes"],
        ok: false,
        detail: `the token lacks ${missing.join(", ")}`,
        fix: FIX.scopes,
      };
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

/* Security: The app installation behind a token, from one viewer and organization read. */
async function readLinearInstallation(client: LinearClient): Promise<Installation> {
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
function createLinearInstallAuth(input: {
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
    for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt++) {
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
        // Why: The lock is never handed back, so a reader looks for the refreshed token instead of waiting out the lock.
        await wait(Math.min(Math.max(lock.retryAtMs - now(), 0), REFRESH_POLL_MS));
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
        // Invariant: A token that another reader or a reconnect saved during this refresh is good, so this refusal is about the spent one.
        const saved = await read();
        if (saved !== null && saved.accessToken !== current.accessToken) {
          held = saved;
          return saved.accessToken;
        }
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

/* Security: Linear as a source plugin. It connects a workspace through the source connect flow: the Linear app install with actor=app and PKCE, or the token from the environment. The token, its refresh and the OAuth client stay inside the install; the client and webhook signing secret come only from the plugin's settings. */
export function createLinearSource(options: LinearSourceOptions = {}) {
  const envOf = (context: IssueSourceContext) => context.host?.env ?? options.env ?? {};
  const fetchOf = (context: IssueSourceContext) => context.host?.fetch ?? options.fetch ?? fetch;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const installs = new Map<string, { context: IssueSourceContext; client: LinearClient }>();
  const settingsOf = (context: IssueSourceContext) =>
    linearSourceSettings(context.config, envOf(context));

  function installed(workspaceId: string) {
    const install = installs.get(workspaceId);
    if (!install) throw new Error("Linear is not connected.");
    return install;
  }

  /* Why: An admin can save the settings in another Paws process, so the mirror reads them for each event. */
  async function savedConfig(context: IssueSourceContext): Promise<JsonValue> {
    const saved = await context.host?.savedConfigs?.(context.install.workspaceId);
    return (saved?.get(context.install.id) as JsonValue | undefined) ?? context.config;
  }

  async function webhookSecretOf(
    context: IssueSourceContext,
    batch?: ReadonlyMap<string, unknown>,
  ): Promise<string | null> {
    // Security: A different web process can rotate the secret or disconnect this installation.
    const current = batch ?? (await context.host?.savedConfigs?.(context.install.workspaceId));
    if (current && !current.has(context.install.id)) return null;
    const settings = current
      ? linearSourceSettings(current.get(context.install.id), envOf(context))
      : settingsOf(context);
    return settings.webhookSecret;
  }

  async function deliveries() {
    const active = [...installs.values()];
    const current = await active[0]?.context.host?.savedConfigs?.();
    return Promise.all(
      active
        .filter(({ context }) => !current || current.has(context.install.id))
        .map(async ({ context }) => ({ context, secret: await webhookSecretOf(context, current) })),
    );
  }

  function authOf(context: IssueSourceContext): LinearAuth {
    return createLinearInstallAuth({
      state: context.state,
      now: () => context.now(),
      client: async () => settingsOf(context),
      fetch: fetchOf(context),
      wait,
    });
  }

  function clientOf(context: IssueSourceContext, auth = authOf(context)): LinearClient {
    return createLinearClient({
      auth,
      fetch: fetchOf(context),
      now: context.now,
      metrics: context.host?.count,
      log: context.host?.log,
    });
  }

  async function verify(context: IssueSourceContext, token: StoredToken) {
    await context.state.setSecret(TOKEN, JSON.stringify(token));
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
    const token = tokenOf(await context.state.secret(TOKEN));
    if (token === null) return { connected: false, reason: "Linear is not connected." };
    const flagged = await context.state.get(RECONNECT);
    if (isRecord(flagged) && typeof flagged["reason"] === "string")
      return { connected: false, reason: flagged["reason"] };
    const settings = settingsOf(context);
    if (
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
    const settings = settingsOf(context);
    const row = (
      id: keyof typeof LABELS,
      ok: boolean,
      detail: string,
      fix?: string,
    ): IssueProviderHealthRow =>
      ok || fix === undefined
        ? { id, label: LABELS[id], ok, detail }
        : { id, label: LABELS[id], ok, detail, fix };
    const rows: IssueProviderHealthRow[] = [
      settings.client === "unset"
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
    if (link.connected) {
      const scopes = scopeRow(tokenOf(await context.state.secret(TOKEN)));
      if (scopes) rows.push(scopes);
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
    if (settings.webhooks)
      rows.push(
        (await webhookSecretOf(context)) === null
          ? row("linear-webhook", false, "no webhook signing secret saved", FIX.webhook)
          : row("linear-webhook", true, "secret configured (settings)"),
      );
    return rows;
  }

  /* Why: Two signs that Linear disabled the webhook: Paws found a session by polling that no webhook announced, or nothing arrived for an hour while work is open. */
  async function webhookHealth(
    context: IssueSourceContext,
  ): Promise<IssueProviderHealthRow | null> {
    if (!settingsOf(context).webhooks) return null;
    const { state, install } = context;
    const [session, missed] = [await state.get(WEBHOOK_SESSION), await state.get(WEBHOOK_MISSED)];
    const { lastAt = null, openWork = false } =
      (await context.host?.webhookDeliveries?.(install.instance)) ?? {};
    const row = { id: "linear-webhook-delivery", label: LABELS["linear-webhook-delivery"] };
    const warning = {
      ...row,
      fix: FIX.delivery,
      ...(lastAt === null ? {} : { lastOkAt: lastAt }),
    };
    if (typeof missed === "number" && missed > (typeof session === "number" ? session : -Infinity))
      return {
        ...warning,
        ok: false,
        detail: "Linear session webhooks aren't arriving; Paws is polling every minute",
      };
    if (lastAt !== null && openWork && context.now() - lastAt > WEBHOOK_SILENCE_MS)
      return {
        ...warning,
        ok: true,
        level: "warn",
        detail:
          "Linear may have disabled the Paws webhook: nothing arrived for over an hour while work is open",
      };
    return { ...row, ok: true, detail: "no sign Linear disabled the webhook" };
  }

  const mirrors = new WeakMap<IssueSourceContext, LinearSessionMirror>();
  function mirrorOf(context: IssueSourceContext): LinearSessionMirror {
    const client = clientOf(context);
    const made =
      mirrors.get(context) ??
      createLinearSessionMirror({
        activityDetail: context.host?.activityDetail,
        sessionUrl: context.host?.sessionUrl,
        log: context.host?.log,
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
        settings: async () => linearMirrorSettings(await savedConfig(context)),
        now: context.now,
      });
    mirrors.set(context, made);
    return made;
  }

  function providerOf(context: IssueSourceContext): IssueProvider {
    const { install, state } = context;
    const settings = settingsOf(context);
    const client = clientOf(context);
    const access = createLinearAccessReads(client, async () => settingsOf(context).clientId);
    const appUserId = async () => {
      return installationOf(await state.get(INSTALLATION))?.appUserId ?? settings.appUserId;
    };
    const delegation = createLinearIssueDelegation(client);
    const pollSource = createIntakePollSource(client, {
      teamId: settings.team,
      appUserId: settings.appUserId,
    });
    const tracker = createLinearTracker(client);
    let requesting: { issueId: string; sessionId: string | null } | null = null;
    const assignments = assignmentStarts({
      context,
      poll: pollSource,
      history: context.host?.issueHistory,
      handled: context.host?.handledStart,
      mirror: mirrorOf(context),
      create: (issueId) =>
        tracker.createSessionOnIssue({ issueId }, { signal: AbortSignal.timeout(10_000) }),
    });
    const base = createLinearIssueProvider({
      deferSessionStart: true,
      log: context.host?.log,
      instance: install.instance,
      tracker,
      webhookSecret: () => webhookSecretOf(context),
      pollSource,
      connection: () => connection(context),
      mirror: mirrorOf(context),
      state,
      takeRequestingSession: (issueId) => {
        const request = requesting;
        requesting = null;
        return request?.issueId === issueId ? request.sessionId : undefined;
      },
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

    installs.set(install.workspaceId, { context, client });

    async function administration(
      raw: string,
      deliveryId: string,
      receivedAtMs: number,
      starts: IssueProviderEvent[],
    ): Promise<IssueConnectionChange[]> {
      const accepted = parseAgentEvent(raw, deliveryId, receivedAtMs);
      if (accepted === null) return [];
      const own = installationOf(await state.get(INSTALLATION))?.organizationId;
      const notice = (change: Partial<IssueConnectionChange>): IssueConnectionChange => ({
        instance: install.instance,
        eventId: deliveryId,
        change: "access_changed",
        occurredAtMs: receivedAtMs,
        ...change,
      });
      const admin = parseLinearAdministration(accepted);
      if (admin === null || admin.organizationId !== own) return [];
      const { clientId } = settingsOf(context);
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
      if (admin.kind === "revoked")
        await state.set(RECONNECT, {
          reason: "Linear app access was revoked. Disconnect and connect Linear again.",
        });
      return [notice({ change, occurredAtMs })];
    }

    async function removeLinkNotice(issueId: string) {
      try {
        const key = linkAccountKey(issueId);
        const ids = linkNoticeIds(await state.get(key));
        if (!ids.length) return;
        for (const id of ids)
          await tracker.deleteIssueAttachment!(id, { signal: AbortSignal.timeout(10_000) });
        await state.delete(key);
      } catch {
        context.host?.log?.("Linear could not remove the account link notice.");
      }
    }

    return {
      ...base,
      async prepareStart(issueId, eventId, at) {
        requesting = null;
        if (assignments.matches(issueId, eventId, at)) {
          const viewer = await appUserId();
          if (!viewer || !(await assignments.prepare(issueId, eventId, at, viewer))) return false;
        }
        await removeLinkNotice(issueId);
        return true;
      },
      async startAllowed(issueId, { eventId, occurredAtMs, finalAttempt }) {
        const sessionId = /^session:(.+):created$/.exec(eventId)?.[1];
        const assigned = assignments.matches(issueId, eventId, occurredAtMs);
        if (!sessionId && !assigned) return false;
        requesting = { issueId, sessionId: sessionId ?? null };
        if (sessionId && (await assignments.reserved(issueId, sessionId))) return false;
        const viewer = await appUserId();
        if (!viewer) throw new Error("Linear app identity is unavailable.");
        const observed = await delegation(issueId, viewer, AbortSignal.timeout(10_000)).then(
          ({ delegated }) => delegated,
          (error: unknown) => {
            if (!finalAttempt || assigned) throw error;
            // Why: Match the built-in fallback only after the intake retry budget is exhausted.
            context.host?.log?.("Linear could not confirm delegation on the final attempt.");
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
      async accepts(issue, request) {
        const viewer = await appUserId();
        if (!viewer) throw new Error("Linear app identity is unavailable.");
        const { externalId } = issue;
        const signal = request?.signal ?? AbortSignal.timeout(10_000);
        const { open, delegated } = await delegation(externalId, viewer, signal);
        return delegated || (open && (await state.get(startedFromPawsKey(externalId))) !== null);
      },
      canReadTeam: (teamId, request) => access.team(teamId, request),
      async projects(cursor, request) {
        const app = installationOf(await state.get(INSTALLATION));
        if (!app || !access.projects) throw new Error("Connect this tracker again.");
        return access.projects({ ...app, cursor, team: settings.team }, request);
      },
      files: {
        origin: "https://uploads.linear.app",
        download: createLinearFileTransfer({
          client,
          auth: authOf(context),
          fetch: fetchOf(context),
        }).download,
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
      webhookHealth: () => webhookHealth(context),
    };
  }

  // Invariant: A separate PKCE verifier per member flow, without sharing the app install's PKCE slot.
  async function memberGrant(context: IssueSourceContext, state: string) {
    const { clientId, clientSecret } = settingsOf(context);
    if (!clientId || !clientSecret) throw new Error("The Linear OAuth client is not set.");
    const codeVerifier = createHmac("sha256", clientSecret)
      .update("identify:" + state)
      .digest("base64url");
    return { clientId, clientSecret, codeVerifier };
  }

  return {
    definition: linearSourceDefinition,
    label: "Linear",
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
          throw new Error("Linear account linking was not completed.");
        const install = installationOf(await context.state.get(INSTALLATION));
        if (!install) throw new Error("Linear is not connected.");
        const signal = AbortSignal.timeout(15_000);
        const request: FetchLike = (url, init) =>
          fetchOf(context)(url, { ...init, signal, redirect: "error" });
        const { accessToken } = await exchangeLinearCode({
          ...(await memberGrant(context, state)),
          code,
          redirectUri: callbackUrl,
          fetch: request,
        });
        const client = createLinearClient({
          now: context.now,
          metrics: context.host?.count,
          log: context.host?.log,
          fetch: request,
          auth: {
            hasToken: async () => true,
            ensureFresh: async () => accessToken,
            async forceRefresh() {
              throw new Error("Linear refused the account link.");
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
      const settings = settingsOf(context);
      const env = envOf(context);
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
        throw new Error("Save the Linear OAuth client ID and secret first.");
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
      const settings = settingsOf(context);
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
        fetch: fetchOf(context),
        now: context.now(),
      });
      return verify(context, { ...token, clientId: settings.clientId });
    },

    async disconnect(context) {
      installs.delete(context.install.workspaceId);
      const token = tokenOf(await context.state.secret(TOKEN));
      if (token === null) return;
      const response = await fetchOf(context)(REVOKE_URL, {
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

    async webhookReady() {
      return (await deliveries()).some(({ secret }) => secret !== null);
    },

    async receive(request) {
      const signature = request.headers.get("linear-signature");
      const id = request.headers.get("linear-delivery");
      if (!id || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return null;
      const active = await deliveries();
      const waiting = { accountId: null, session: false };
      if (!active.length) return waiting;
      const rawBody = new Uint8Array(await request.arrayBuffer());
      const now = active[0]!.context.now();
      const signed = active.find(
        ({ secret }) => verifyLinearDelivery({ signature, secret, rawBody, now }).ok,
      );
      if (!signed) return null;
      const raw = Buffer.from(rawBody).toString("utf8");
      const event = parseAgentEvent(raw, id, now);
      if (!event) return null;
      const accountId = readString(JSON.parse(raw) as Record<string, unknown>, "organizationId");
      if (!accountId) return waiting;
      // Security: A signature for a different connected workspace cannot authorize this delivery.
      for (const { context, secret } of [signed, ...active.filter((entry) => entry !== signed)]) {
        const app = installationOf(await context.state.get(INSTALLATION));
        if (app?.organizationId !== accountId) continue;
        return secret === signed.secret ? { accountId, session: event.action !== "other" } : null;
      }
      return waiting;
    },

    sessionStart: {
      hint: "An issue identifier, or the link to a root comment thread.",
      example: "ENG-123 or a Linear comment link",
      target: parseLinearSessionTarget,
      async start(workspaceId, target, url, signal, authorize, receive) {
        const install = installed(workspaceId);
        const { context } = install;
        const app = installationOf(await context.state.get(INSTALLATION));
        if (!app) throw new Error("Linear is not connected.");
        const auth = authOf(context);
        return createSessionStarter({
          client: clientOf(context, {
            ...auth,
            async assertAuthorized() {
              await auth.assertAuthorized?.();
              if (installs.get(workspaceId) !== install)
                throw new Error("The Linear installation changed.");
              await authorize(app.organizationId);
            },
          }),
          log: context.host?.log,
          appUserId: app.appUserId,
          organizationId: app.organizationId,
          async receive(session) {
            if (!(await receive(session, sessionCreatedKey(session.sessionId)))) return;
            await context.state.set(startedFromPawsKey(session.issueId), session.createdAtMs);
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
    },

    async member(workspaceId, userId, signal) {
      const { context, client } = installed(workspaceId);
      const app = installationOf(await context.state.get(INSTALLATION));
      if (!app) throw new Error("Linear is not connected.");
      return readLinearMember(client, app.organizationId, userId, signal);
    },

    async testIssues(workspaceId, scope, identifier, signal) {
      const { client } = installed(workspaceId);
      return createLinearProjectIssues(client).status(scope, identifier, signal);
    },
  } satisfies IssueSource;
}
