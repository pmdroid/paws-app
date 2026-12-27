import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText, Output, APICallError, NoObjectGeneratedError, type LanguageModel } from "ai";
import { z } from "zod";
import { ulid } from "../core";
import { openSecret, sealSecret } from "../credentials";
import * as data from "../db";
import { defineApiKeySignIn } from "../plugins";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
const keys = {
  anthropic: defineApiKeySignIn("Anthropic", "https://api.anthropic.com/v1/models", (key) => ({
    "x-api-key": key,
    "anthropic-version": "2023-06-01",
  })),
  openai: defineApiKeySignIn("OpenAI", "https://api.openai.com/v1/models", bearer),
  openrouter: defineApiKeySignIn("OpenRouter", "https://openrouter.ai/api/v1/key", bearer),
} as const;
type Provider = keyof typeof keys;
const checkKey = (provider: Provider, key: string) => keys[provider].check(key);
const change = z.strictObject({
  revision: z.int().nonnegative(),
  enabled: z.boolean().optional(),
  provider: z.enum(["anthropic", "openai", "openrouter"]).optional(),
  key: z.string().trim().min(1).max(4096).optional(),
  model: z
    .string()
    .regex(/^[\w./:-]{1,200}$/)
    .optional(),
  limit: z.int().nonnegative().optional(),
});
type Settings = {
  revision: number;
  enabled: boolean;
  provider: Provider;
  model: string;
  limit: number;
  refused: boolean;
};
const defaults: Settings = {
  revision: 0,
  enabled: true,
  provider: "anthropic",
  model: "claude-haiku-5-5",
  limit: 10000000,
  refused: false,
};
type Host = {
  store: data.Db;
  secretsDir: string;
  check?: typeof checkKey;
  model?: Exclude<LanguageModel, string>;
  fetch?: typeof fetch;
};
export type HelperHost = Host;

export async function helperReady(store: data.Db, workspaceId: string) {
  return store.transaction(function* (q) {
    return (yield* read(q, workspaceId)).status === "ready";
  });
}

const name = (id: string) => "helper-" + id;

export function* hasHelperKeySteps(q: data.Q, workspaceId: string) {
  return !!(yield* data.readSecretSteps(q, name(workspaceId)))?.value;
}

function* read(q: data.Q, id: string) {
  const { busy, used } = yield* data.helperBudgetSteps(q, id);
  const secret = yield* data.readSecretSteps(q, name(id));
  const stored = yield* data.readSettingSteps(q, name(id));
  const settings: Settings = stored ? JSON.parse(stored) : defaults;
  const status = !secret?.value
    ? "no-key"
    : !settings.enabled
      ? "off"
      : settings.refused
        ? "refused"
        : used >= settings.limit
          ? "limit"
          : "ready";
  return { settings, secret, busy, status, used } as const;
}
function* save(q: data.Q, id: string, next: Settings) {
  yield* data.updateSettingSteps(q, name(id), () =>
    JSON.stringify({ ...next, revision: next.revision + 1 }),
  );
}
function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function manageHelpers(request: Request, principal: WorkspacePrincipal, host: Host) {
  if (!isWorkspaceAdmin(principal.role)) return response({ error: "forbidden" }, 403);
  const { store, secretsDir } = host;
  const id = principal.workspaceId;
  const load = () => store.transaction((q) => read(q, id));
  const state = async () => {
    const { settings, status, secret, used } = await load();
    return response({ ...settings, configured: !!secret?.value, status, used });
  };
  try {
    if (request.method === "GET") return await state();
    if (!["PUT", "POST", "DELETE"].includes(request.method))
      return response({ error: "method" }, 405);
    const parsed = change.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return response({ error: "invalid" }, 400);
    const { revision, key, ...patch } = parsed.data;
    const { settings, secret } = await load();
    const conflict = () => response({ error: "conflict" }, 409);
    if (settings.revision !== revision) return conflict();
    const remove = request.method === "DELETE",
      recheck = request.method === "POST";
    const next = { ...settings, ...(remove || recheck ? {} : patch) };
    if (remove) next.refused = false;
    if (next.provider !== settings.provider) {
      if (!key) return response({ error: "no-key" }, 400);
      next.model = patch.model ?? (next.provider === "anthropic" ? defaults.model : "");
      if (!next.model) return response({ error: "model" }, 400);
    }
    const current =
      (recheck || patch.model) && secret?.value && openSecret(secretsDir, name(id), secret.value);
    if (current && next.model.includes(current)) return response({ error: "invalid" }, 400);
    let value: string | null | undefined;
    if (remove) value = null;
    else if (key || recheck) {
      const token = recheck ? current : key;
      if (!token) return response({ error: "no-key" }, 400);
      if (next.model.includes(token)) return response({ error: "invalid" }, 400);
      next.refused = !(await (host.check ?? checkKey)(next.provider, token));
      if (next.refused && !recheck) return response({ error: "refused" }, 400);
      if (!next.refused) value = sealSecret(secretsDir, name(id), token);
    }
    const done = await store.transaction(function* (q) {
      if ((yield* read(q, id)).settings.revision !== revision) return false;
      if (value !== undefined)
        yield* data.writeSecretSteps(q, name(id), value, secret?.version ?? null);
      yield* save(q, id, next);
      return true;
    });
    return done ? await state() : conflict();
  } catch {
    return response({ error: "unavailable" }, 503);
  }
}

function direct({ provider, model }: Settings, apiKey: string, send = fetch) {
  const options = {
    apiKey,
    fetch: ((url, init) => send(url, { ...init, redirect: "error" })) as typeof fetch,
  };
  switch (provider) {
    case "anthropic":
      return createAnthropic({ ...options, baseURL: "https://api.anthropic.com/v1" })(model);
    case "openai":
      return createOpenAI({ ...options, baseURL: "https://api.openai.com/v1" })(model);
    case "openrouter":
      return createOpenRouter({ ...options, baseURL: "https://openrouter.ai/api/v1" })(model);
  }
}

type Purpose =
  | "classify"
  | "select_repository"
  | "repository_summary"
  | "finding_groups"
  | "probe_distill";
type Input = { workspaceId: string; purpose: Purpose; prompt: string; signal: AbortSignal };
type Result<T> =
  | { answer: T }
  | {
      reason:
        | "no-key"
        | "off"
        | "refused"
        | "limit"
        | "busy"
        | "cancelled"
        | "timeout"
        | "context-limit"
        | "invalid-answer"
        | "unavailable";
    };
export function callHelper<T>(
  host: Host,
  input: Input & { schema: z.ZodType<T> },
): Promise<Result<T>>;
export function callHelper(
  host: Host,
  input: Input & { schema?: undefined },
): Promise<Result<string>>;
export async function callHelper(
  host: Host,
  input: Input & { schema?: z.ZodType },
): Promise<Result<unknown>> {
  const { workspaceId, purpose, prompt, schema, signal } = input;
  const id = ulid();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const call = await host.store.transaction(function* (q) {
    const { settings, secret, status, busy } = yield* read(q, workspaceId);
    if (status !== "ready") return { reason: status } as const;
    if (busy >= 4) return { reason: "busy" } as const;
    if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" } as const;
    const { provider, model } = settings;
    yield* data.startHelperSteps(q, { id, workspaceId, purpose, provider, model });
    return { settings, secret: secret! };
  });
  if (call.reason) return { reason: call.reason };
  let tokens = 0,
    refused = false;
  try {
    const model =
      host.model ??
      direct(
        call.settings,
        openSecret(host.secretsDir, name(workspaceId), call.secret.value!),
        host.fetch,
      );
    for (let attempt = 0; ; attempt++) {
      try {
        const options = {
          model,
          prompt,
          maxRetries: 0,
          maxOutputTokens: 4096,
          abortSignal: deadline,
          onWarning: () => undefined,
        };
        const result = schema
          ? await generateText({ ...options, output: Output.object({ schema }) })
          : await generateText(options);
        tokens += result.totalUsage.totalTokens ?? 0;
        return { answer: result.output };
      } catch (error) {
        if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" } as const;
        const status = APICallError.isInstance(error) ? error.statusCode : undefined;
        if (
          purpose === "probe_distill" &&
          APICallError.isInstance(error) &&
          (status === 413 ||
            ((status === 400 || status === 422) &&
              /context[ _](window|length)|too many tokens|prompt is too long|input token count/i.test(
                error.message + " " + error.responseBody,
              )))
        )
          return { reason: "context-limit" } as const;
        if (status === 401 || status === 403) {
          refused = true;
          return { reason: "refused" } as const;
        }
        if (NoObjectGeneratedError.isInstance(error)) {
          tokens += error.usage?.totalTokens ?? 0;
          if (attempt) return { reason: "invalid-answer" } as const;
        } else if (attempt || !(status === 429 || (status && status >= 500 && status < 600)))
          return { reason: "unavailable" } as const;
      }
    }
  } catch {
    return { reason: "unavailable" } as const;
  } finally {
    await host.store.transaction(function* (q) {
      if (refused) {
        const { settings, secret } = yield* read(q, workspaceId);
        if (secret?.version === call.secret.version)
          yield* save(q, workspaceId, { ...settings, refused: true });
      }
      yield* data.finishHelperSteps(q, id, tokens);
    });
  }
}
