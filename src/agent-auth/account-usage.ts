import { z } from "zod";
import {
  staleProviderUsageSteps,
  usageAccountsSteps,
  saveProviderUsageSteps,
  readAgentAuthSteps,
  agentAccountSignInMethodSteps,
  writeAgentAuthSteps,
  type Db,
  type Q,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import {
  agentSignIn,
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

export function createSignInPolicy(
  plugin: (id: string) => AgentProvider | undefined,
): NonNullable<Q["signInPolicy"]> {
  const builtins = new Map(builtinAgentProviders().map((p) => [p.definition.name, p]));
  return (agent, id, billing) => {
    const provider = builtins.get(agent) ?? plugin(agent);
    if (!provider || provider.definition.name !== agent) return undefined;
    try {
      const method = agentSignIn(provider, billing, id);
      return {
        renewable: method.kind === "device" || method.kind === "browser",
        quotaRecheckMs: method.kind === "browser" ? method.quotaRecheckMs : undefined,
      };
    } catch {
      return undefined;
    }
  };
}

type UsageProvider = Pick<AgentProvider, "usage"> &
  Partial<Pick<AgentProvider, "signIns" | "defaultSignIn" | "definition">>;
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
  async function readUsage(
    provider: Pick<AgentProvider, "usage">,
    blob: string,
    method?: AgentSignIn,
  ): Promise<z.infer<typeof UsageResult>> {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => late.reject(new Error("Usage read timed out")),
      options.readTimeoutMs ?? READ_TIMEOUT_MS,
    );
    try {
      const files = CredentialFiles.parse(JSON.parse(blob));
      if (method?.kind === "token" && method.tokenHealth) {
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
  async function read(
    account: Awaited<ReturnType<typeof accounts>>[number],
    provider: UsageProvider,
  ) {
    if (
      account.auth === "api_key" ||
      (provider.definition && provider.definition.name !== account.agent)
    )
      return;
    let method: AgentSignIn | undefined;
    if (provider.signIns) {
      const id = account.signInMethod ?? provider.defaultSignIn?.subscription;
      method = provider.signIns.find((m) => m.id === id && m.billing === "subscription");
      if (!method) return;
    }
    const startedAt = now();
    const credential = await options.store.transaction(function* (q) {
      const stored = yield* readAgentCredentialSteps(q, options.secretsDir, account.id, true);
      if ((yield* agentAccountSignInMethodSteps(q, account.id)) !== account.signInMethod)
        return null;
      return stored;
    });
    if (!credential?.blob || credential.agent !== account.agent) return;
    const files: { path: string }[] = JSON.parse(credential.blob);
    if (files.some((file) => file.path === ".paws/api-key.json")) return;
    const result = await readUsage(provider, credential.blob, method);
    await options.store.transaction(function* (q) {
      const current = yield* readAgentCredentialSteps(q, options.secretsDir, account.id, true);
      const installed = providerFor(account.agent);
      if (current?.version !== credential.version || !installed) return;
      if (
        method &&
        !installed.signIns?.some(
          (m) => m.id === method.id && m.billing === method.billing && m.kind === method.kind,
        )
      )
        return;
      if ((yield* agentAccountSignInMethodSteps(q, account.id)) !== account.signInMethod) return;
      if (result.state === "ok") {
        yield* saveProviderUsageSteps(q, account, result.limits, startedAt);
        return;
      }
      yield* staleProviderUsageSteps(
        q,
        account,
        result.state === "unavailable" ? result.message : "Sign in again to see usage",
        now(),
      );
      if (result.state !== "sign-in-refused") return;
      const raw = yield* readAgentAuthSteps(q, account.id);
      yield* writeAgentAuthSteps(
        q,
        account.id,
        JSON.stringify({
          ...(raw ? JSON.parse(raw) : {}),
          health: "auth-expired",
          version: credential.version,
          failures: 1,
          retryAt:
            method?.kind === "token" || result.retryAfterMs === null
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
        const provider = providerFor(account.agent);
        if (!provider) continue;
        const previous = active.get(account.id);
        if (previous && !id) {
          await previous;
          continue;
        }
        const pending = (previous ?? Promise.resolve()).then(() => read(account, provider));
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
