import { SUPPORTED_AGENTS } from "../core";
import { z } from "zod";
import {
  AgentAccountError,
  agentCredentialCiphertextSteps,
  bindToOwnerRunnersSteps,
  getAgentAccountSteps,
  agentAccountOverviewSteps,
  createAgentAccountSteps,
  AGENT_ACCOUNT_NAMES,
  ownerHasAgentAccountSteps,
  orderAgentAccountsSteps,
  setAgentAccountEnabledSteps,
  setAgentAccountAuthSteps,
  setAgentAccountExtraUsageSteps,
  removeAgentAccountSteps,
  renameAgentAccountSteps,
  signOutAgentAccountSteps,
  emitJobReady,
  acceptGoogleTermsSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import {
  agentCredentialAuth,
  readAgentCredentialSteps,
  writeAgentCredentialSteps,
} from "../credentials";
import {
  legacyAgent,
  RunnerAgentIdSchema,
  ClaudeOAuthTokenSchema,
  claudeTokenHealth,
  type RunnerAgentSignIn,
  type RunnerCodingAgent,
} from "../runner-protocol";
import { agentSignIn, type AgentProvider } from "../plugins";
import {
  accountProvider,
  guardedProvider,
  runnerAgentSignInRefusal,
  BrowserSignInError,
  PluginSignInError,
} from "../agent-auth";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

import { PastedKey, saveApiKeySteps, workspaceKeys, workspacePayer } from "./workspace-keys";

const CENTRAL =
  /^\/api\/runners\/agent-accounts(?:\/(order)|\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\/(extra-usage|enabled|sign-in|credential|device|token|api-key|google-sign-in|google-terms))?)?$/;

const agent = z.union([
  z.enum(SUPPORTED_AGENTS),
  RunnerAgentIdSchema.refine((id) => !legacyAgent(id)),
]);
const PLUGIN_ACTIONS = new Set(["api-key", "credential", "device", "enabled", "token"]);
type PluginSignIns = { keyVendor?: string; signIn?: "device" | "token"; tokenHelp?: string };
const Rename = z.strictObject({ label: z.string().trim().min(1).max(80) });
const Create = Rename.extend({ agent });
const Order = z.strictObject({ agent, ids: z.array(z.string().min(1).max(128)).max(64) });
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

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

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
    requiredAgents?: () => readonly string[];
    provider?: (agent: string) => AgentProvider;
    canRunWork?: (principal: WorkspacePrincipal) => Promise<boolean>;
    checkClaudeToken?: (token: string) => Promise<boolean>;
    checkApiKey?: (agent: RunnerCodingAgent, key: string) => Promise<boolean>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const plan = agentSignIn(accountProvider("opencode"), "subscription", "google-ai-plan");
  const googleNotice = plan.kind === "browser" ? plan.notice : undefined;
  const find =
    options.provider ?? ((id: string) => accountProvider(id, now, options.checkClaudeToken));
  const resolve = (id: string) => (legacyAgent(id) ? find(id) : guardedProvider(find(id)));
  return async function browser(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    const keys = /^\/api\/runners\/agent-accounts\/workspace-keys(?:\/([^/]+))?$/.exec(path);
    const payer = path === "/api/runners/agent-accounts/payer";
    if ((keys || payer) && options.store) {
      try {
        if (payer)
          return await workspacePayer(request, principal, { ...options, store: options.store });
        return await workspaceKeys(
          request,
          principal,
          { ...options, store: options.store },
          keys?.[1],
        );
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError)
          return json({ error: "Invalid workspace API key request." }, 400);
        return json({ error: "Workspace keys are unavailable. Try again." }, 503);
      }
    }
    const match = CENTRAL.exec(path);
    if (!match || !options.store) return null;
    const { store } = options;
    const { workspaceId } = principal;
    const [, order, accountId, action] = match;
    const method = request.method;
    const userId = principal.userId;
    const agentName = (id: string) =>
      legacyAgent(id)
        ? Promise.resolve(AGENT_ACCOUNT_NAMES[id])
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
      const methods = signIns.filter(
        (m) => m.id === defaultSignIn.subscription || m.id === defaultSignIn.api_key,
      );
      const key = methods.find((m) => m.kind === "api-key");
      const token = methods.find((m) => m.kind === "token");
      return {
        ...(key ? { keyVendor: key.vendor } : {}),
        ...(token ? { signIn: "token" as const, tokenHelp: token.help } : {}),
        ...(methods.some((m) => m.kind === "device") ? { signIn: "device" as const } : {}),
      };
    };
    try {
      const requireOwner = async (id: string) => {
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, id));
        if (account.ownerUserId !== userId)
          throw new AgentAccountError(
            "not-your-account",
            "Agent account belongs to another member",
          );
        if (!legacyAgent(account.agent) && (action || method !== "DELETE")) {
          await requireInstalled(account.agent);
          if (action && !PLUGIN_ACTIONS.has(action))
            throw new AgentAccountError("removed", "This agent doesn't support that sign-in.");
        }
        if (account.agent === "grok" && (action || method !== "DELETE"))
          throw new AgentAccountError("removed", "Grok is no longer supported");
      };
      if (action === "google-terms" && method === "POST") {
        if (!isWorkspaceAdmin(principal.role))
          return json({ error: "Only a workspace admin can accept Google's notice." }, 403);
        await store.transaction((q) =>
          acceptGoogleTermsSteps(q, { workspaceId, accountId: accountId!, userId, now: now() }),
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
          const result = [];
          for (const account of accounts) {
            if (account.agent === "grok") {
              result.push(account);
              continue;
            }
            const stored =
              options.secretsDir && account.credential
                ? yield* readAgentCredentialSteps(q, options.secretsDir, account.id, true)
                : null;
            const files: { path: string; data: string }[] = stored?.blob
              ? JSON.parse(stored.blob)
              : [];
            const auth = stored?.blob ? agentCredentialAuth(files) : null;
            if (auth) yield* setAgentAccountAuthSteps(q, account.id, auth);
            if (auth === "api_key") {
              result.push({
                ...account,
                auth,
                usage: { limits: [], observedAt: now(), unavailable: "Billed per use" },
              });
              continue;
            }
            if (!legacyAgent(account.agent)) {
              result.push(account);
              continue;
            }
            if (account.signInMethod) {
              let email: string | null = null;
              try {
                const signIn = agentSignIn(
                  resolve(account.agent),
                  "subscription",
                  account.signInMethod,
                );
                if (signIn.kind === "browser")
                  email = signIn.accountName?.({ files, expiresAt: 0 }) ?? null;
              } catch {
                email = null;
              }
              result.push(email ? { ...account, email } : account);
              continue;
            }
            const file = files.find(
              (entry: { path: string }) => entry.path === ".claude/paws-oauth.json",
            );
            const token = file
              ? ClaudeOAuthTokenSchema.parse(
                  JSON.parse(Buffer.from(file.data, "base64").toString("utf8")),
                )
              : null;
            result.push({
              ...account,
              ...(token
                ? {
                    health: claudeTokenHealth(token.expiresAt, now()),
                    credential: { ...account.credential, expiresAt: token.expiresAt },
                  }
                : {}),
            });
          }
          const installed = q.agentProviders?.();
          const ids = new Set(
            [...(installed?.keys() ?? []), ...accounts.map((a) => a.agent)].filter(
              (id) => !legacyAgent(id),
            ),
          );
          const plugins = Array.from(ids, (id) => ({
            id,
            label: installed?.get(id) ?? id,
            installed: installed?.has(id) ?? false,
            ...(installed?.has(id) ? pluginSignIns(id) : {}),
          }));
          return { accounts: result, ...(plugins.length ? { plugins } : {}) };
        });
        return json({
          canManage: true,
          admin: isWorkspaceAdmin(principal.role),
          googleNotice,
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
      if (action === "google-sign-in" && (method === "POST" || method === "PUT")) {
        const { browserStart, browserFinish } = options.agentAuth ?? {};
        if (!browserStart || !browserFinish)
          return json({ error: "Google sign-in is unavailable." }, 503);
        const refused = json(
          {
            error: "A workspace admin must accept Google's notice first.",
            notice: googleNotice,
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
        if (!legacyAgent(input.agent)) {
          const { keyVendor, signIn } = pluginSignIns(input.agent);
          if (!keyVendor && !signIn)
            throw new AgentAccountError("invalid", `${name} doesn't use member accounts.`);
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
        const signIn = agentSignIn(provider, "subscription");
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
        if (!secretsDir || (!options.provider && !options.checkClaudeToken))
          return json({ error: "Token sign-in is unavailable." }, 503);
        const refused = await refusal("oauth_token");
        if (refused) return refused;
        const createdAt = now();
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const provider = resolve(account.agent);
        const signIn = agentSignIn(provider, "subscription");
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
      if (action === "api-key" && method === "PUT") {
        const { secretsDir, checkApiKey } = options;
        if (!secretsDir || (!options.provider && !checkApiKey))
          return json({ error: "API key sign-in is unavailable." }, 503);
        const refused = await refusal("api_key");
        if (refused) return refused;
        const account = await store.run((q) => getAgentAccountSteps(q, workspaceId, accountId!));
        const codingAgent = account.agent;
        if (codingAgent === "grok") return json({ error: "Grok is no longer supported" }, 400);
        const signIn = agentSignIn(resolve(codingAgent), "api_key");
        if (signIn.kind !== "api-key")
          return json({ error: "API key sign-in is unavailable." }, 503);
        const provider = signIn.vendor;
        const { key } = PastedKey.parse(await request.json());
        const accepted = await (
          checkApiKey && legacyAgent(codingAgent)
            ? checkApiKey(codingAgent, key)
            : signIn.check(key)
        ).catch((error: unknown) => {
          journalCaught(error, "account-management.checkApiKey", null);
          return null;
        });
        if (accepted === null)
          return json(
            { error: `${provider} could not be reached to check the key. Try again.` },
            503,
          );
        if (!accepted) return json({ error: `This key was not accepted by ${provider}.` }, 400);
        const createdAt = now();
        await store.transaction(function* (q) {
          yield* saveApiKeySteps(q, secretsDir, accountId!, codingAgent, key, signIn.id, createdAt);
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
