import { z } from "zod";
import {
  staleProviderUsageSteps,
  usageAccountsSteps,
  saveProviderUsageSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
  type Db,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import { builtinAgentProviders, type AgentProvider, type AgentUsageResult } from "../plugins";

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

export function createAccountUsage(options: {
  store: Db;
  secretsDir: string;
  now?: () => number;
  /* Invariant: Asked before the built-in agents. Return undefined for an agent it does not know. */
  provider?: (agent: string) => Pick<AgentProvider, "usage"> | undefined;
  readTimeoutMs?: number;
}) {
  const now = options.now ?? Date.now;
  const builtins = new Map(builtinAgentProviders(now).map((p) => [p.definition.name, p]));
  const providerFor = (agent: string) => options.provider?.(agent) ?? builtins.get(agent);
  const active = new Map<string, Promise<void>>();
  async function readUsage(
    provider: Pick<AgentProvider, "usage">,
    blob: string,
  ): Promise<z.infer<typeof UsageResult>> {
    if (!provider.usage) return unavailable("This agent does not report usage");
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => late.reject(new Error("Usage read timed out")),
      options.readTimeoutMs ?? READ_TIMEOUT_MS,
    );
    try {
      const files = CredentialFiles.parse(JSON.parse(blob));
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
    provider: Pick<AgentProvider, "usage">,
  ) {
    const startedAt = now();
    const credential = await options.store.run((q) =>
      readAgentCredentialSteps(q, options.secretsDir, account.id),
    );
    if (!credential?.blob) return;
    const files: { path: string }[] = JSON.parse(credential.blob);
    if (files.some((file) => file.path === ".paws/api-key.json")) return;
    const result = await readUsage(provider, credential.blob);
    await options.store.transaction(function* (q) {
      const current = yield* readAgentCredentialSteps(q, options.secretsDir, account.id);
      if (current?.version !== credential.version) return;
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
          retryAt: result.retryAfterMs === null ? undefined : now() + result.retryAfterMs,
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
