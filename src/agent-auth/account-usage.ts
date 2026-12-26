import { z } from "zod";
import { legacySignInMethod } from "./methods";
import {
  staleProviderUsageSteps,
  usageAccountsSteps,
  saveProviderUsageSteps,
  readAgentAuthSteps,
  lockUsageAccountSteps,
  type Q,
  writeAgentAuthSteps,
  type Db,
} from "../db";
import { agentCredentialAuth, readAgentCredentialSteps } from "../credentials";
import {
  builtinAgentProviders,
  type AgentSignIn,
  type AgentProvider,
  type AgentUsageResult,
} from "../plugins";

const CredentialFiles = z.array(z.object({ path: z.string(), data: z.string() }));
const READ_TIMEOUT_MS = 45_000;
const UsageResult = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    limits: z
      .array(
        z.object({
          window: z.string().min(1).max(200),
          usedPercent: z.number(),
          resetsAt: z.number().nullable(),
        }),
      )
      .max(64),
  }),
  z.object({
    state: z.literal("sign-in-refused"),
    retryAfterMs: z.number().nonnegative().nullable(),
  }),
  z.object({
    state: z.literal("unavailable"),
    code: z.enum(["token-expired", "no-access", "vendor-error"]),
    message: z
      .string()
      .min(1)
      .transform((text) => text.slice(0, 200)),
  }),
]) satisfies z.ZodType<AgentUsageResult, unknown>;
const unavailable = (message: string) =>
  ({ state: "unavailable", code: "vendor-error", message }) as const;

type UsageProvider = Pick<AgentProvider, "usage"> &
  Partial<Pick<AgentProvider, "signIns" | "definition">>;
export function createAccountUsage(options: {
  store: Db;
  secretsDir: string;
  now?: () => number;
  /* Invariant: Asked before the built-in agents. Return undefined for an agent it does not know. */
  provider?: (agent: string) => UsageProvider | undefined;
  readTimeoutMs?: number;
}) {
  const now = options.now ?? Date.now;
  const builtins = new Map(builtinAgentProviders(now).map((p) => [p.definition.name, p]));
  const providerFor = (agent: string) => options.provider?.(agent) ?? builtins.get(agent);
  const active = new Map<string, Promise<void>>();
  type Account = Awaited<ReturnType<typeof accounts>>[number];
  type Files = z.infer<typeof CredentialFiles>;
  function resolve(account: Account, files: Files) {
    const provider = providerFor(account.agent);
    if (!provider || (provider.definition && provider.definition.name !== account.agent)) return;
    const builtin = builtins.get(account.agent)?.signIns;
    const signIns = provider.signIns ?? builtin;
    const methods = signIns?.filter((m) => m.billing === "subscription");
    if (!methods) return;
    const id =
      account.signInMethod ??
      (signIns === builtin ? legacySignInMethod(account.agent, files) : undefined);
    if (id === undefined && methods.length !== 1) return;
    const method = methods.find((m) => id === undefined || m.id === id);
    if (method) return { provider, method };
  }
  async function readUsage(
    provider: Pick<AgentProvider, "usage">,
    files: Files,
    method: AgentSignIn,
  ): Promise<z.infer<typeof UsageResult>> {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => late.reject(new Error("Usage read timed out")),
      options.readTimeoutMs ?? READ_TIMEOUT_MS,
    );
    try {
      if (method.kind === "token" && method.tokenHealth) {
        const at = now();
        const result = method.tokenHealth({ files, expiresAt: 0 }, at);
        if (result && Number.isSafeInteger(result.expiresAt) && result.expiresAt <= at)
          return {
            state: "unavailable",
            code: "token-expired",
            message: "Sign in again to see usage",
          };
      }
      if (!provider.usage) return unavailable("This agent does not report usage");
      return UsageResult.parse(
        await Promise.race([provider.usage({ files, expiresAt: 0 }), late.promise]),
      );
    } catch {
      return unavailable("Usage unavailable");
    } finally {
      clearTimeout(timer);
    }
  }
  function* currentCredential(q: Q, account: Account) {
    const stored = yield* readAgentCredentialSteps(q, options.secretsDir, account.id, true);
    // Security: Even an expired lease may have rotated the token before losing contact.
    if (stored?.refreshLease) return;
    const live = yield* lockUsageAccountSteps(q, account.id);
    if (!live || live.agent !== account.agent || live.auth === "api_key") return;
    if (live.signInMethod !== account.signInMethod) return;
    return stored;
  }
  async function read(account: Account) {
    const startedAt = now();
    const credential = await options.store.transaction((q) => currentCredential(q, account));
    if (!credential?.blob || credential.agent !== account.agent) return;
    let files: Files;
    try {
      files = CredentialFiles.parse(JSON.parse(credential.blob));
    } catch {
      return;
    }
    if (agentCredentialAuth(files) === "api_key") return;
    // Security: A plugin may have been disabled while queued or while loading credentials.
    const live = resolve(account, files);
    if (!live) return;
    const { provider, method } = live;
    const result = await readUsage(provider, files, method);
    await options.store.transaction(function* (q) {
      const current = yield* currentCredential(q, account);
      if (current?.version !== credential.version) return;
      const installed = resolve(account, files);
      if (installed?.method.id !== method.id || installed.method.kind !== method.kind) return;
      if (result.state === "ok") {
        yield* saveProviderUsageSteps(q, account, result.limits, startedAt);
        return;
      }
      const raw =
        result.state === "sign-in-refused" ? yield* readAgentAuthSteps(q, account.id, true) : null;
      const state = raw ? JSON.parse(raw) : {};
      if (state.lockUntil > now()) return;
      yield* staleProviderUsageSteps(
        q,
        account,
        result.state === "unavailable" ? result.message : "Sign in again to see usage",
        now(),
      );
      if (result.state !== "sign-in-refused") return;
      yield* writeAgentAuthSteps(
        q,
        account.id,
        JSON.stringify({
          ...state,
          health: "auth-expired",
          version: credential.version,
          failures: 1,
          retryAt:
            method.kind === "token" || result.retryAfterMs === null
              ? undefined
              : now() + result.retryAfterMs,
        }),
      );
    });
  }
  function accounts() {
    return options.store.run(usageAccountsSteps);
  }
  return {
    async tick(id?: string) {
      const failures: unknown[] = [];
      for (const account of await accounts()) {
        if (id && account.id !== id) continue;
        if (account.auth === "api_key" || !providerFor(account.agent)) continue;
        const previous = active.get(account.id);
        if (previous && !id) {
          await previous;
          continue;
        }
        const pending = (previous ?? Promise.resolve()).then(() => read(account));
        active.set(account.id, pending);
        try {
          await pending;
        } catch (error) {
          failures.push(error);
        } finally {
          if (active.get(account.id) === pending) active.delete(account.id);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Provider usage poll failed");
    },
  };
}
