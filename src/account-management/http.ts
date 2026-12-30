import { z } from "zod";
import {
  AgentAccountError,
  workspacePluginSwitchesSteps,
  agentFacts,
  agentLabel,
  type AgentAccountOverview,
  agentAccountRouteSteps,
  readRequiredAccountsSteps,
  agentCredentialCiphertextSteps,
  bindToOwnerRunnersSteps,
  getAgentAccountSteps,
  agentAccountOverviewSteps,
  lockUsageAccountSteps,
  createAgentAccountSteps,
  ownerHasAgentAccountSteps,
  setAgentAccountEnabledSteps,
  setAgentAccountAuthSteps,
  setAgentAccountExtraUsageSteps,
  removeAgentAccountSteps,
  signOutAgentAccountSteps,
  emitJobReady,
  acceptSignInNoticeSteps,
  type Db,
} from "../db";
import { journal, journalCaught } from "../journal";
import { readAgentCredentialSteps, writeAgentCredentialSteps } from "../credentials";
import type { RunnerAgentSignIn } from "../runner-protocol";
import { isOwnAgent, type AgentWithSignIns, type InferenceProvider } from "../plugins";
import {
  browserSignIns,
  guardedProvider,
  runnerAgentSignInRefusal,
  BrowserSignInError,
  PluginSignInError,
  type PluginAgents,
} from "../agent-auth";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { JsonBodyError } from "../webhook-body";
import { accountContracts as contracts, HTTP_CONTRACTS } from "./http-contracts";
import { json, providerKeyRequest, providerKeyStatesSteps } from "./provider-keys";
import { workspacePayer } from "./workspace-keys";

const CENTRAL =
  /^\/api\/runners\/agent-accounts(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\/(extra-usage|enabled|sign-in|credential|device|token|browser-sign-in|notice))?)?$/;

const PROVIDER_KEY =
  /^\/api\/runners\/agent-accounts(\/workspace)?\/provider-keys\/([a-z][a-z0-9-]{0,63})(\/check)?$/;

const TokenHealth = z.object({
  health: z.enum(["healthy", "expiring"]),
  expiresAt: z.int().nonnegative(),
});
const PLUGIN_ACTIONS = new Set(["credential", "device", "enabled", "token"]);
type PluginSignIns = { signIn?: "device" | "token" };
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
      signOutUnusedPersonal?(workspaceId: string): Promise<void>;
    };
    /* Why: Paws' own agents, each from its installed package. */
    providers?: readonly AgentWithSignIns[];
    plugins?: PluginAgents;
    /* Why: Every agent that runs, Paws' own and the others. Without it, only Paws' own. */
    agents?: () => readonly AgentWithSignIns[];
    inferenceProviders?: readonly InferenceProvider[];
    canRunWork?: (principal: WorkspacePrincipal) => Promise<boolean>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const { providers = [] } = options;
  const keyHost = { ...options, agents: options.agents ?? (() => providers) };
  const own = (id: string) => providers.find(({ definition }) => definition.name === id);
  const resolve = (id: string) => {
    const plugin = isOwnAgent(id) ? undefined : options.plugins?.(id);
    const provider = plugin ? guardedProvider(plugin) : own(id);
    if (!provider)
      throw new PluginSignInError(
        `The plugin for ${options.store ? agentLabel(options.store, id) : id} isn't running. An admin can install it under Workspace › Plugins.`,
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
    const match = CENTRAL.exec(path);
    if (!options.store || (!match && !key)) return null;
    const method = request.method;
    const pattern = key
      ? path.replace(/(\/provider-keys\/)[^/]+/, "$1:provider")
      : match?.[1] && !payer
        ? path.replace(/agent-accounts\/[^/]+/, "agent-accounts/:id")
        : path;
    const contract = HTTP_CONTRACTS.find(
      (entry) => entry.method === method && entry.path === pattern,
    );
    if (contract?.request && request.headers.get("content-type") !== "application/json") {
      const headers = new Headers(request.headers);
      headers.set("content-type", "application/json");
      request = new Request(request, { headers });
    }
    if (key || payer) {
      const host = { ...keyHost, store: options.store };
      try {
        if (!key) return await workspacePayer(request, principal, host);
        const target = { name: key[2]!, workspace: key[1] !== undefined, check: !!key[3] };
        return await providerKeyRequest(request, principal, host, target);
      } catch (error) {
        if (error instanceof ContractResponseError) throw error;
        const invalid =
          error instanceof ContractBodyError ||
          error instanceof JsonBodyError ||
          error instanceof z.ZodError ||
          error instanceof SyntaxError;
        // Security: The error may hold the key.
        if (!invalid) journal("An API key request failed.");
        const body = {
          error: invalid
            ? "The API key request is invalid."
            : "API keys are unavailable. Try again.",
        };
        const status = invalid ? 400 : 503;
        return contract ? send(contract, status, body) : json(body, status);
      }
    }
    if (!match) return null;
    const { store } = options;
    const { workspaceId } = principal;
    const [, accountId, action] = match;
    const userId = principal.userId;
    const belongsToMember = (account: { ownerUserId: string | null }) =>
      account.ownerUserId === userId;
    const requireInstalled = (id: string) => {
      const name = agentFacts(store, id)?.label;
      if (name === undefined)
        throw new AgentAccountError("removed", "This agent's plugin is not installed.");
      return name;
    };
    const pluginSignIns = (id: string): PluginSignIns => {
      let provider: AgentWithSignIns;
      try {
        provider = resolve(id);
      } catch {
        return {};
      }
      const login = provider.signIns.find(({ kind }) => kind !== "browser");
      return login ? { signIn: login.kind === "token" ? "token" : "device" } : {};
    };
    try {
      const requireOwner = async (id: string) => {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, id));
        if (!belongsToMember(account))
          throw new AgentAccountError(
            "not-your-account",
            "Agent account belongs to another member",
          );
        const signIn = await store.run((q) => agentAccountRouteSteps(q, id));
        if (signIn?.auth === "api_key")
          throw new AgentAccountError(
            "invalid",
            "This is an API key. Save or remove keys under Providers.",
          );
        if (!isOwnAgent(account.agent) && (action || method !== "DELETE")) {
          requireInstalled(account.agent);
          if (action && !PLUGIN_ACTIONS.has(action))
            throw new AgentAccountError("removed", "This agent doesn't support that sign-in.");
        }
      };
      if (action === "notice" && method === "POST") {
        if (!isWorkspaceAdmin(principal.role))
          return send(contracts.notice, 403, {
            error: "Only a workspace admin can accept this sign-in's notice.",
          });
        await store.transaction((q) =>
          acceptSignInNoticeSteps(q, { workspaceId, accountId: accountId!, userId, now: now() }, [
            ...browserSignIns(providers).keys(),
          ]),
        );
        return send(contracts.notice, 200, { ok: true, acceptedBy: userId, acceptedAt: now() });
      }
      if (accountId) await requireOwner(accountId);
      const refusal = async (signIn: RunnerAgentSignIn) => {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const refused = runnerAgentSignInRefusal(resolve(account.agent), signIn);
        if (!refused) return null;
        return contract ? send(contract, 400, { error: refused }) : json({ error: refused }, 400);
      };
      if (!accountId && method === "GET") {
        const accounts = await store.run((q) =>
          agentAccountOverviewSteps(q, workspaceId, now(), userId),
        );
        const metadata = await store.transaction(function* (q) {
          function* details(account: AgentAccountOverview) {
            const { agent, id } = account;
            const unavailable = () => ({
              ...account,
              usage: { limits: [], observedAt: now(), unavailable: "Agent not installed" },
            });
            const installed = () => agentFacts(q, agent) !== undefined;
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
            // Security: A plugin may have been switched off while waiting for the credential.
            if (!installed()) return unavailable();
            let provider: AgentWithSignIns;
            try {
              provider = resolve(agent);
              if (provider.definition.name !== agent) return unavailable();
            } catch {
              return unavailable();
            }
            const signIn = provider.signIns.find((m) => m.id === live.signInMethod);
            if (!signIn) return unavailable();
            if (live.auth !== "subscription") {
              yield* setAgentAccountAuthSteps(q, id, "subscription");
              if (!installed()) return unavailable();
            }
            const credential = { files, expiresAt: 0 };
            try {
              if (
                signIn.kind === "browser" &&
                account.signIn?.id === signIn.id &&
                isOwnAgent(agent)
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
          for (const account of accounts) if (!account.apiKey) result.push(yield* details(account));
          const installed = q.agentProviders?.();
          const ids = new Set(
            [...(installed?.keys() ?? []), ...result.map((a) => a.agent)].filter(
              (id) => !isOwnAgent(id),
            ),
          );
          const plugins = Array.from(ids, (id) => ({
            id,
            label: agentLabel(q, id),
            installed: installed?.has(id) ?? false,
            ...(installed?.has(id) ? pluginSignIns(id) : {}),
          }));
          const offAgents = (yield* workspacePluginSwitchesSteps(q, workspaceId)).off
            .filter((id) => id.startsWith("agent-provider:"))
            .map((id) => id.slice("agent-provider:".length));
          const owner = { workspaceId, ownerUserId: userId };
          const inferenceKeys = yield* providerKeyStatesSteps(q, owner, keyHost);
          /* Why: The personal page needs the method for each installed agent even after sign-in succeeds. The admin report also includes other members. */
          const rules = yield* readRequiredAccountsSteps(q, workspaceId);
          const requirements = Object.fromEntries(
            Object.entries(rules).filter(([id]) => agentFacts(q, id) && !offAgents.includes(id)),
          );
          return {
            accounts: result,
            requirements,
            offAgents,
            providers: inferenceKeys,
            ...(plugins.length ? { plugins } : {}),
          };
        });
        return send(contracts.list, 200, {
          canManage: true,
          admin: isWorkspaceAdmin(principal.role),
          ...metadata,
        });
      }
      if (action === "device" && (method === "POST" || method === "GET")) {
        if (!options.agentAuth) {
          const body = { error: "Device sign-in is unavailable." };
          return method === "GET" ? send(contracts.poll, 503, body) : json(body, 503);
        }
        const refused = await refusal("central");
        if (refused) return refused;
        const result = await options.agentAuth.device(workspaceId, accountId!, method === "POST");
        return method === "GET" ? send(contracts.poll, 200, result) : json(result);
      }
      if (method === "GET") return json({ error: "Unsupported agent account request." }, 405);
      if (action === "browser-sign-in" && (method === "POST" || method === "PUT")) {
        const { browserStart, browserFinish } = options.agentAuth ?? {};
        if (!browserStart || !browserFinish) {
          const body = { error: "This sign-in is unavailable." };
          return method === "PUT" ? send(contracts.finish, 503, body) : json(body, 503);
        }
        const { agent } = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const refused = {
          error: "A workspace admin must accept this sign-in's notice first.",
          notice: browserSignIns(providers).get(agent)?.notice,
        };
        if (method === "POST") {
          const started = await browserStart(workspaceId, accountId!);
          return started ? json(started) : json(refused, 409);
        }
        const { address } = await readBody(contracts.finish, request, 24 * 1024);
        return (await browserFinish(workspaceId, accountId!, address))
          ? send(contracts.finish, 200, { ok: true })
          : send(contracts.finish, 409, refused);
      }
      if (!accountId && method === "POST") {
        const input = await readBody(contracts.create, request, 24 * 1024);
        const name = requireInstalled(input.agent);
        if (!isOwnAgent(input.agent)) {
          const { signIn } = pluginSignIns(input.agent);
          if (!signIn)
            throw new AgentAccountError(
              "invalid",
              `No installed provider has a login for ${name}. Save a key under Providers.`,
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
        return send(contracts.create, 201, { id: account.id, agent: account.agent });
      }
      if (action === "extra-usage" && method === "PUT") {
        const { extraUsage } = await readBody(contracts.extraUsage, request, 24 * 1024);
        const cleared = await store.transaction((q) =>
          setAgentAccountExtraUsageSteps(q, {
            workspaceId,
            accountId: accountId!,
            extraUsage,
            now: now(),
          }),
        );
        if (cleared) emitJobReady(store);
        return send(contracts.extraUsage, 200, { ok: true });
      }
      if (action === "enabled" && method === "PUT") {
        const { enabled } = await readBody(contracts.enabled, request, 24 * 1024);
        await store.transaction((q) =>
          setAgentAccountEnabledSteps(q, {
            workspaceId,
            accountId: accountId!,
            enabled,
            now: now(),
          }),
        );
        return send(contracts.enabled, 200, { ok: true });
      }
      if (
        accountId &&
        method === "DELETE" &&
        (!action || action === "credential") &&
        options.agentAuth?.signOut
      ) {
        const failed = await options.agentAuth.signOut(workspaceId, accountId, !action);
        if (failed) journalCaught(failed, "account-management.revoke", null);
        const body = failed ? { ok: true, revoked: false } : { ok: true };
        return send(action ? contracts.signOut : contracts.remove, 200, body);
      }
      if (accountId && !action && method === "DELETE") {
        await store.transaction((q) =>
          removeAgentAccountSteps(q, { workspaceId, accountId, now: now() }),
        );
        return send(contracts.remove, 200, { ok: true });
      }
      if (action === "sign-in" && method === "POST") {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const provider = resolve(account.agent);
        const { label, signIns } = provider;
        const signIn = signIns.find(({ kind }) => kind !== "browser");
        if (!signIn)
          return send(contracts.signIn, 400, {
            error: `${label} has no plan login here. Install its provider first.`,
          });
        return send(contracts.signIn, 400, {
          error:
            signIn.kind === "token"
              ? `${label} signs in with a pasted token. ${signIn.description}`
              : `${label} signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.`,
        });
      }
      if (action === "token" && method === "PUT") {
        const { secretsDir } = options;
        if (!secretsDir)
          return send(contracts.token, 503, { error: "Token sign-in is unavailable." });
        const refused = await refusal("oauth_token");
        if (refused) return refused;
        const createdAt = now();
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const provider = resolve(account.agent);
        const signIn = provider.signIns.find(({ kind }) => kind === "token");
        if (signIn?.kind !== "token")
          return send(contracts.token, 503, { error: "Token sign-in is unavailable." });
        const { token } = await readBody(contracts.token, request, 24 * 1024);
        const accepted = await signIn.check(token).catch((error: unknown) => {
          journalCaught(error, "account-management.token", null);
          return undefined;
        });
        if (accepted === undefined)
          return send(contracts.token, 503, {
            error: `${provider.label} could not be reached to check the token. Try again.`,
          });
        if (!accepted)
          return send(contracts.token, 400, {
            error: `This token was not accepted by ${provider.label}.`,
          });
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
        return send(contracts.token, 200, { ok: true });
      }
      if (action === "credential" && method === "DELETE") {
        await store.transaction((q) =>
          signOutAgentAccountSteps(q, { workspaceId, accountId: accountId!, now: now() }),
        );
        return send(contracts.signOut, 200, { ok: true });
      }
      return json({ error: "Unsupported agent account request." }, 405);
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      let status = 500;
      let message = "Agent accounts are unavailable. Refresh to try again.";
      if (
        error instanceof PluginSignInError ||
        error instanceof BrowserSignInError ||
        error instanceof AgentAccountError
      ) {
        message = error.message;
        status =
          error instanceof PluginSignInError
            ? 503
            : error instanceof AgentAccountError
              ? (STATUS[error.code] ?? 400)
              : 400;
      } else if (
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        error instanceof ContractBodyError ||
        error instanceof JsonBodyError
      ) {
        status = 400;
        message = "The agent account request is invalid.";
      } else journalCaught(error, "account-management.browser", null);
      return contract
        ? send(contract, status, { error: message })
        : json({ error: message }, status);
    }
  };
}
