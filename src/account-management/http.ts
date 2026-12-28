import { isSupportedAgent, SUPPORTED_AGENTS } from "../core";
import { z } from "zod";
import {
  AgentAccountError,
  workspacePluginSwitchesSteps,
  runnerAgentName,
  type AgentAccountOverview,
  agentAccountRouteSteps,
  agentCredentialCiphertextSteps,
  lockWorkspaceKeysSteps,
  OLD_KEY_METHOD,
  oldKeyAccountsSteps,
  stillWorkspaceAdminSteps,
  bindToOwnerRunnersSteps,
  getAgentAccountSteps,
  agentAccountOverviewSteps,
  lockUsageAccountSteps,
  createAgentAccountSteps,
  ownerHasAgentAccountSteps,
  orderAgentAccountsSteps,
  setAgentAccountEnabledSteps,
  setAgentAccountAuthSteps,
  setAgentAccountExtraUsageSteps,
  removeAgentAccountSteps,
  renameAgentAccountSteps,
  signOutAgentAccountSteps,
  emitJobReady,
  acceptSignInNoticeSteps,
  type Db,
} from "../db";
import { journal, journalCaught } from "../journal";
import {
  agentCredentialAuth,
  readAgentCredentialSteps,
  writeAgentCredentialSteps,
} from "../credentials";
import { RunnerAgentIdSchema, type RunnerAgentSignIn } from "../runner-protocol";
import { agentSignIn, type AgentProvider, type InferenceProvider } from "../plugins";
import {
  browserSignIns,
  legacySignInMethod,
  guardedProvider,
  runnerAgentSignInRefusal,
  BrowserSignInError,
  PluginSignInError,
  type PluginAgents,
} from "../agent-auth";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

import { json, providerKeyRequest, providerKeyStatesSteps } from "./provider-keys";
import { workspacePayer } from "./workspace-keys";

const CENTRAL =
  /^\/api\/runners\/agent-accounts(?:\/(order)|\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\/(extra-usage|enabled|sign-in|credential|device|token|browser-sign-in|notice))?)?$/;

const PROVIDER_KEY =
  /^\/api\/runners\/agent-accounts(\/workspace)?\/provider-keys\/([a-z][a-z0-9-]{0,63})$/;

const builtins = z.enum(SUPPORTED_AGENTS);
const TokenHealth = z.object({
  health: z.enum(["healthy", "expiring"]),
  expiresAt: z.int().nonnegative(),
});
const Agent = z.union([builtins, RunnerAgentIdSchema.refine((id) => !isSupportedAgent(id))]);
const PLUGIN_ACTIONS = new Set(["credential", "device", "enabled", "token"]);
type PluginSignIns = { signIn?: "device" | "token"; tokenHelp?: string };
const Rename = z.strictObject({ label: z.string().trim().min(1).max(80) });
const Create = Rename.extend({ agent: Agent });
const Order = z.strictObject({ agent: Agent, ids: z.array(z.string().min(1).max(128)).max(64) });
const ExtraUsage = z.strictObject({ extraUsage: z.boolean() });
const Enabled = z.strictObject({ enabled: z.boolean() });

const PastedAddress = z.strictObject({ address: z.string().trim().min(1).max(4096) });
const PastedToken = z.strictObject({ token: z.string().trim().min(1).max(512) });
const STATUS: Record<string, number> = {
  "not-your-account": 403,
  "not-your-runner": 403,
  not_found: 404,
  foreign_workspace: 404,
  removed: 404,
  duplicate: 409,
  runner_unsupported: 409,
};

export function createAccountManagement(
  options: {
    store?: Db;
    secretsDir?: string;
    now?: () => number;
    agentAuth?: {
      device(workspaceId: string, id: string, start: boolean): Promise<unknown>;
      browserStart?(workspaceId: string, id: string): Promise<{ url: string } | null>;
      browserFinish?(workspaceId: string, id: string, address: string): Promise<boolean>;
      signOut?(workspaceId: string, id: string, remove?: boolean): Promise<unknown>;
    };
    /* Why: Paws' own agents, each from its installed package. */
    providers?: readonly AgentProvider[];
    plugins?: PluginAgents;
    /* Why: Every agent that runs, Paws' own and the others. Without it, only Paws' own. */
    agents?: () => readonly AgentProvider[];
    inferenceProviders?: readonly InferenceProvider[];
    canRunWork?: (principal: WorkspacePrincipal) => Promise<boolean>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const { providers = [] } = options;
  const browsers = browserSignIns(providers);
  const keyHost = { ...options, agents: options.agents ?? (() => providers) };
  const own = (id: string) => providers.find(({ definition }) => definition.name === id);
  const resolve = (id: string) => {
    const plugin = isSupportedAgent(id) ? undefined : options.plugins?.(id);
    const provider = plugin ? guardedProvider(plugin) : own(id);
    if (!provider)
      throw new PluginSignInError(
        `The plugin for ${runnerAgentName(id)} isn't running. An admin can install it under Workspace › Plugins.`,
      );
    return provider;
  };
  return async function browser(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    const key = PROVIDER_KEY.exec(path);
    const payer = path === "/api/runners/agent-accounts/payer";
    if ((key || payer) && options.store) {
      const host = { ...keyHost, store: options.store };
      try {
        if (!key) return await workspacePayer(request, principal, host);
        const target = { name: key[2]!, workspace: key[1] !== undefined };
        return await providerKeyRequest(request, principal, host, target);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError)
          return json({ error: "The API key request is invalid." }, 400);
        // Security: The error may hold the key.
        journal("An API key request failed.");
        return json({ error: "API keys are unavailable. Try again." }, 503);
      }
    }
    const match = CENTRAL.exec(path);
    if (!match || !options.store) return null;
    const { store } = options;
    const { workspaceId } = principal;
    const [, order, accountId, action] = match;
    const method = request.method;
    const userId = principal.userId;
    const belongsToMember = (account: { ownerUserId: string | null }) =>
      account.ownerUserId === userId;
    const agentName = (id: string) =>
      isSupportedAgent(id)
        ? Promise.resolve(resolve(id).label)
        : store.run(function* (q) {
            yield* [];
            return q.agentProviders?.()?.get(id);
          });
    const requireInstalled = async (id: string) => {
      const name = await agentName(id);
      if (name === undefined)
        throw new AgentAccountError("removed", "This agent's plugin is not installed.");
      return name;
    };
    const pluginSignIns = (id: string): PluginSignIns => {
      let provider: AgentProvider;
      try {
        provider = resolve(id);
      } catch {
        return {};
      }
      const { signIns, defaultSignIn } = provider;
      const login = signIns.find((m) => m.id === defaultSignIn.subscription);
      if (login?.kind === "token") return { signIn: "token", tokenHelp: login.help };
      return login?.kind === "device" ? { signIn: "device" } : {};
    };
    try {
      const removes = accountId !== undefined && !action && method === "DELETE";
      if (removes && isWorkspaceAdmin(principal.role)) {
        const owner = { workspaceId, ownerUserId: null };
        const removed = await store.transaction(function* (q) {
          yield* lockWorkspaceKeysSteps(q, workspaceId);
          if (!(yield* oldKeyAccountsSteps(q, owner)).some(({ id }) => id === accountId))
            return false;
          if (!(yield* stillWorkspaceAdminSteps(q, { workspaceId, userId }))) return false;
          yield* removeAgentAccountSteps(q, { workspaceId, accountId, now: now() });
          return true;
        });
        if (removed) return json({ ok: true });
      }
      const requireOwner = async (id: string) => {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, id));
        if (!belongsToMember(account))
          throw new AgentAccountError(
            "not-your-account",
            "Agent account belongs to another member",
          );
        const signIn = await store.run((q) => agentAccountRouteSteps(q, id));
        const oldKey = (signIn?.method ?? OLD_KEY_METHOD) === OLD_KEY_METHOD;
        if (signIn?.auth === "api_key" && !(removes && oldKey))
          throw new AgentAccountError(
            "invalid",
            "This is an API key. Save or remove keys under Providers.",
          );
        if (!isSupportedAgent(account.agent) && (action || method !== "DELETE")) {
          await requireInstalled(account.agent);
          if (action && !PLUGIN_ACTIONS.has(action))
            throw new AgentAccountError("removed", "This agent doesn't support that sign-in.");
        }
      };
      if (action === "notice" && method === "POST") {
        if (!isWorkspaceAdmin(principal.role))
          return json({ error: "Only a workspace admin can accept this sign-in's notice." }, 403);
        await store.transaction((q) =>
          acceptSignInNoticeSteps(q, { workspaceId, accountId: accountId!, userId, now: now() }, [
            ...browsers.keys(),
          ]),
        );
        return json({ ok: true, acceptedBy: userId, acceptedAt: now() });
      }
      if (accountId) await requireOwner(accountId);
      const refusal = async (signIn: RunnerAgentSignIn) => {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const refused = runnerAgentSignInRefusal(resolve(account.agent), signIn);
        return refused ? json({ error: refused }, 400) : null;
      };
      if (!order && !accountId && method === "GET") {
        const accounts = await store.run((q) =>
          agentAccountOverviewSteps(q, workspaceId, now(), userId),
        );
        const metadata = await store.transaction(function* (q) {
          function* details({ keyMethod, ...account }: AgentAccountOverview) {
            const { agent, id } = account;
            if (keyMethod !== undefined) return { ...account, usage: null, oldKey: true };
            const unavailable = () => ({
              ...account,
              usage: { limits: [], observedAt: now(), unavailable: "Agent not installed" },
            });
            const installed = () => isSupportedAgent(agent) || q.agentProviders?.()?.has(agent);
            if (!installed()) return unavailable();
            if (!account.credential || !options.secretsDir || !account.enabled) return account;
            const stored = yield* readAgentCredentialSteps(q, options.secretsDir, id, true);
            const live = yield* lockUsageAccountSteps(q, id);
            if (
              !stored?.blob ||
              stored.agent !== agent ||
              live?.agent !== agent ||
              !belongsToMember(live) ||
              live.workspaceId !== workspaceId
            )
              return account;
            const files: { path: string; data: string }[] = JSON.parse(stored.blob);
            if (agentCredentialAuth(files) === "api_key") return account;
            // Security: A plugin may have been switched off while waiting for the credential.
            if (!installed()) return unavailable();
            let provider: AgentProvider;
            try {
              provider = resolve(agent);
              if (provider.definition.name !== agent) return unavailable();
            } catch {
              return unavailable();
            }
            const methods = provider.signIns;
            const methodId =
              live.signInMethod ??
              (isSupportedAgent(agent)
                ? legacySignInMethod(agent, files)
                : methods.length === 1
                  ? methods[0]?.id
                  : undefined);
            const signIn = methods.find((m) => m.id === methodId);
            if (!signIn) return live.signInMethod ? unavailable() : account;
            if (live.auth !== "subscription") {
              yield* setAgentAccountAuthSteps(q, id, "subscription");
              if (!installed()) return unavailable();
            }
            const credential = { files, expiresAt: 0 };
            try {
              if (
                signIn.kind === "browser" &&
                account.signIn?.id === signIn.id &&
                isSupportedAgent(agent)
              ) {
                const email = signIn.accountName?.(credential);
                return email ? { ...account, email } : account;
              }
              if (signIn.kind !== "token" || !signIn.tokenHealth) return account;
              const token = signIn.tokenHealth(credential, now());
              if (!token) return account;
              const { health, expiresAt } = TokenHealth.parse(token);
              return { ...account, health, credential: { ...account.credential, expiresAt } };
            } catch {
              // Security: Plugin errors may contain a credential. Keep the saved sign-in intact.
              return account;
            }
          }
          const result = [];
          for (const account of accounts)
            if (account.keyMethod === undefined || account.keyMethod === OLD_KEY_METHOD)
              result.push(yield* details(account));
          const installed = q.agentProviders?.();
          const ids = new Set(
            [...(installed?.keys() ?? []), ...result.map((a) => a.agent)].filter(
              (id) => !isSupportedAgent(id),
            ),
          );
          const plugins = Array.from(ids, (id) => ({
            id,
            label: installed?.get(id) ?? runnerAgentName(id),
            installed: installed?.has(id) ?? false,
            ...(installed?.has(id) ? pluginSignIns(id) : {}),
          }));
          const offAgents = (yield* workspacePluginSwitchesSteps(q, workspaceId)).off
            .filter((id) => id.startsWith("agent-provider:"))
            .map((id) => id.slice("agent-provider:".length));
          const owner = { workspaceId, ownerUserId: userId };
          const inferenceKeys = yield* providerKeyStatesSteps(q, owner, keyHost);
          return {
            accounts: result,
            offAgents,
            providers: inferenceKeys,
            ...(plugins.length ? { plugins } : {}),
          };
        });
        return json({
          canManage: true,
          admin: isWorkspaceAdmin(principal.role),
          ...metadata,
        });
      }
      if (action === "device" && (method === "POST" || method === "GET")) {
        if (!options.agentAuth) return json({ error: "Device sign-in is unavailable." }, 503);
        const refused = await refusal("central");
        if (refused) return refused;
        return json(await options.agentAuth.device(workspaceId, accountId!, method === "POST"));
      }
      if (method === "GET") return json({ error: "Unsupported agent account request." }, 405);
      if (action === "browser-sign-in" && (method === "POST" || method === "PUT")) {
        const { browserStart, browserFinish } = options.agentAuth ?? {};
        if (!browserStart || !browserFinish)
          return json({ error: "This sign-in is unavailable." }, 503);
        const { agent } = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const refused = json(
          {
            error: "A workspace admin must accept this sign-in's notice first.",
            notice: browsers.get(agent)?.notice,
          },
          409,
        );
        if (method === "POST") {
          const started = await browserStart(workspaceId, accountId!);
          return started ? json(started) : refused;
        }
        const { address } = PastedAddress.parse(await request.json());
        return (await browserFinish(workspaceId, accountId!, address))
          ? json({ ok: true })
          : refused;
      }
      if (!order && !accountId && method === "POST") {
        const input = Create.parse(await request.json());
        const name = await requireInstalled(input.agent);
        if (!isSupportedAgent(input.agent)) {
          const { signIn } = pluginSignIns(input.agent);
          if (!signIn)
            throw new AgentAccountError(
              "invalid",
              `${name} has no login of its own. Save a key under Providers.`,
            );
        }
        const account = await store.transaction(function* (q) {
          if (yield* ownerHasAgentAccountSteps(q, { workspaceId, ownerUserId: userId, ...input }))
            throw new AgentAccountError(
              "duplicate",
              `This member already has a ${name} account. Update its sign-in here instead.`,
            );
          return yield* createAgentAccountSteps(q, {
            workspaceId,
            ownerUserId: userId,
            ...input,
            now: now(),
          });
        });
        return json({ id: account.id, agent: account.agent, label: account.label }, 201);
      }
      if (order && method === "PUT") {
        const input = Order.parse(await request.json());
        for (const id of input.ids) await requireOwner(id);
        await store.transaction((q) =>
          orderAgentAccountsSteps(q, { workspaceId, ownerUserId: userId, ...input, now: now() }),
        );
        return json({ ok: true });
      }
      if (action === "extra-usage" && method === "PUT") {
        const { extraUsage } = ExtraUsage.parse(await request.json());
        const cleared = await store.transaction((q) =>
          setAgentAccountExtraUsageSteps(q, {
            workspaceId,
            accountId: accountId!,
            extraUsage,
            now: now(),
          }),
        );
        if (cleared) emitJobReady(store);
        return json({ ok: true });
      }
      if (action === "enabled" && method === "PUT") {
        const { enabled } = Enabled.parse(await request.json());
        await store.transaction((q) =>
          setAgentAccountEnabledSteps(q, {
            workspaceId,
            accountId: accountId!,
            enabled,
            now: now(),
          }),
        );
        return json({ ok: true });
      }
      if (accountId && !action && method === "PATCH") {
        const { label } = Rename.parse(await request.json());
        const account = await store.transaction((q) =>
          renameAgentAccountSteps(q, { workspaceId, accountId, label, now: now() }),
        );
        return json({ id: account.id, label: account.label });
      }
      if (
        accountId &&
        method === "DELETE" &&
        (!action || action === "credential") &&
        options.agentAuth?.signOut
      ) {
        const failed = await options.agentAuth.signOut(workspaceId, accountId, !action);
        if (failed) journalCaught(failed, "account-management.revoke", null);
        return json(failed ? { ok: true, revoked: false } : { ok: true });
      }
      if (accountId && !action && method === "DELETE") {
        await store.transaction((q) =>
          removeAgentAccountSteps(q, { workspaceId, accountId, now: now() }),
        );
        return json({ ok: true });
      }
      if (action === "sign-in" && method === "POST") {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const provider = resolve(account.agent);
        const { label } = provider;
        const signIn = agentSignIn(provider);
        return json(
          {
            error:
              signIn.kind === "token"
                ? `${label} signs in with a pasted setup token. ${signIn.help}`
                : `${label} signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.`,
          },
          400,
        );
      }
      if (action === "token" && method === "PUT") {
        const { secretsDir } = options;
        if (!secretsDir) return json({ error: "Token sign-in is unavailable." }, 503);
        const refused = await refusal("oauth_token");
        if (refused) return refused;
        const createdAt = now();
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const provider = resolve(account.agent);
        const signIn = agentSignIn(provider);
        if (signIn.kind !== "token") return json({ error: "Token sign-in is unavailable." }, 503);
        const { token } = PastedToken.parse(await request.json());
        const accepted = await signIn.check(token).catch((error: unknown) => {
          journalCaught(error, "account-management.token", null);
          return undefined;
        });
        if (accepted === undefined)
          return json(
            { error: `${provider.label} could not be reached to check the token. Try again.` },
            503,
          );
        if (!accepted)
          return json({ error: `This token was not accepted by ${provider.label}.` }, 400);
        const blob = JSON.stringify(accepted.files);
        await store.transaction(function* (q) {
          const previous = yield* agentCredentialCiphertextSteps(q, accountId!);
          const written = yield* writeAgentCredentialSteps(q, secretsDir, {
            accountId: accountId!,
            runnerId: null,
            version: (previous?.version ?? 0) + 1,
            blob,
            now: createdAt,
            replaced: true,
            signInMethod: signIn.id,
            auth: "subscription",
          });
          if (written !== "written") throw new Error("Agent credential write conflicted");
          yield* bindToOwnerRunnersSteps(q, accountId!, createdAt);
        });
        return json({ ok: true });
      }
      if (action === "credential" && method === "DELETE") {
        await store.transaction((q) =>
          signOutAgentAccountSteps(q, { workspaceId, accountId: accountId!, now: now() }),
        );
        return json({ ok: true });
      }
      return json({ error: "Unsupported agent account request." }, 405);
    } catch (error) {
      if (error instanceof PluginSignInError) return json({ error: error.message }, 503);
      if (error instanceof BrowserSignInError) return json({ error: error.message }, 400);
      if (error instanceof AgentAccountError)
        return json({ error: error.message }, STATUS[error.code] ?? 400);
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return json({ error: "The agent account request is invalid." }, 400);
      journalCaught(error, "account-management.browser", null);
      return json({ error: "Agent accounts are unavailable. Refresh to try again." }, 500);
    }
  };
}
