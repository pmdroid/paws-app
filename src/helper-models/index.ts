import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, Output, APICallError, NoObjectGeneratedError, type LanguageModel } from "ai";
import { z } from "zod";
import { INFERENCE_PROTOCOLS, ulid, type InferenceProtocol } from "../core";
import { savedProviderKeySteps } from "../credentials";
import * as data from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

const change = z.strictObject({
  revision: z.int().nonnegative(),
  enabled: z.boolean().optional(),
  provider: z.string().min(1).max(200).optional(),
  model: z
    .string()
    .regex(/^\S{1,200}$/)
    .optional(),
  limit: z.int().nonnegative().optional(),
});
/* Why: Without a chosen provider no helper runs, so a key saved for coding pays for helpers only once an admin says so. */
const Settings = z.object({
  revision: z.int().default(0),
  enabled: z.boolean().default(true),
  provider: z.string().nullable().default(null),
  model: z.string().default(""),
  limit: z.int().default(10000000),
});
type Settings = z.infer<typeof Settings>;
type Host = {
  store: data.Db;
  secretsDir: string;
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

function* read(q: data.Q, id: string) {
  const { busy, used } = yield* data.helperBudgetSteps(q, id);
  const settings = Settings.parse(JSON.parse((yield* data.readSettingSteps(q, name(id))) ?? "{}"));
  const { provider, enabled, limit } = settings;
  if (provider === null)
    return { settings, busy, used, status: "no-provider", accountIds: [] } as const;
  const { state, accountIds } = yield* data.workspaceProviderKeySteps(q, id, provider);
  const usable = state === "ready" || state === "refused" || state === "used-up";
  const status = usable && !enabled ? "off" : state === "ready" && used >= limit ? "limit" : state;
  return { settings, busy, used, status, accountIds } as const;
}
function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

type Provider = NonNullable<data.Q["inference"]>["providers"][number];

const formatFor = ({ endpoints }: Provider, offered: readonly string[] = INFERENCE_PROTOCOLS) =>
  INFERENCE_PROTOCOLS.find((format) => endpoints[format] && offered.includes(format));

function* modelsSteps(q: data.Q, provider: Provider) {
  return (yield* data.codingModelsSteps(q, provider.name))
    .filter(({ protocols }) => formatFor(provider, protocols))
    .map(({ model }) => model);
}

function* view(q: data.Q, id: string) {
  const { settings, status, used } = yield* read(q, id);
  const providers: { name: string; label: string; models: string[] }[] = [];
  const withoutKey: string[] = [];
  let label = settings.provider;
  for (const provider of q.inference?.providers ?? []) {
    if (provider.name === settings.provider) label = provider.label;
    const { state } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
    if (state === "provider-off") continue;
    if (state === "no-key") withoutKey.push(provider.label);
    else
      providers.push({
        name: provider.name,
        label: provider.label,
        models: yield* modelsSteps(q, provider),
      });
  }
  return { ...settings, label, status, used, providers, withoutKey };
}

function* changeProblemSteps(q: data.Q, host: Host, id: string, next: Settings) {
  const provider = q.inference?.providers.find((entry) => entry.name === next.provider);
  if (!provider) return "no-key";
  const { state, accountIds } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
  if (state === "no-key" || state === "provider-off") return "no-key";
  const models = yield* modelsSteps(q, provider);
  if (!next.model || (models.length && !models.includes(next.model))) return "model";
  // Security: A key pasted as the model would be saved in plain text and shown.
  const key = yield* savedProviderKeySteps(q, host.secretsDir, accountIds);
  return key === null ? "no-key" : next.model.includes(key) ? "model" : null;
}

export async function manageHelpers(request: Request, principal: WorkspacePrincipal, host: Host) {
  if (!isWorkspaceAdmin(principal.role)) return response({ error: "forbidden" }, 403);
  const { store } = host;
  const id = principal.workspaceId;
  try {
    if (request.method === "GET") return response(await store.transaction((q) => view(q, id)));
    if (request.method !== "PUT") return response({ error: "method" }, 405);
    const parsed = change.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return response({ error: "invalid" }, 400);
    const { revision, ...patch } = parsed.data;
    const result = await store.transaction(function* (q) {
      const { settings } = yield* read(q, id);
      if (settings.revision !== revision) return "conflict";
      const next = { ...settings, ...patch, revision: revision + 1 };
      const moved = next.provider !== settings.provider;
      if (moved) next.model = patch.model ?? "";
      if (moved || next.model !== settings.model) {
        const problem = yield* changeProblemSteps(q, host, id, next);
        if (problem) return problem;
      }
      yield* data.updateSettingSteps(q, name(id), () => JSON.stringify(next));
      return yield* view(q, id);
    });
    if (typeof result !== "string") return response(result);
    return response({ error: result }, result === "conflict" ? 409 : 400);
  } catch {
    // Security: The error may hold the key.
    return response({ error: "unavailable" }, 503);
  }
}

type Route = { format: InferenceProtocol; address: string; model: string };

/* Security: The key goes only to the address that the provider's plugin names, never on to where that address redirects. */
function client({ format, address, model }: Route, apiKey: string, send = fetch) {
  const once = (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    send(url, { ...init, redirect: "error" });
  if (format === "anthropic-messages") {
    // Why: Anthropic takes a key only as `x-api-key`, and others with its format may take it only as a bearer.
    const either = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await once(url, init);
      if (answer.status !== 401) return answer;
      await answer.body?.cancel();
      const headers = new Headers(init?.headers);
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${apiKey}`);
      return once(url, { ...init, headers });
    };
    // Why: Claude adds `/v1` to an Anthropic address by itself, and this client doesn't.
    return createAnthropic({ apiKey, baseURL: `${address}/v1`, fetch: either as typeof fetch })(
      model,
    );
  }
  const openai = createOpenAI({ apiKey, baseURL: address, fetch: once as typeof fetch });
  return format === "openai-responses" ? openai.responses(model) : openai.chat(model);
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
        | "no-provider"
        | "not-installed"
        | "provider-off"
        | "no-key"
        | "off"
        | "refused"
        | "used-up"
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
  const startedAt = Date.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const call = await host.store.transaction(function* (q) {
    const { settings, status, busy, accountIds } = yield* read(q, workspaceId);
    if (status !== "ready") return { reason: status } as const;
    if (busy >= 4) return { reason: "busy" } as const;
    if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" } as const;
    const { model } = settings;
    const provider = q.inference!.providers.find((entry) => entry.name === settings.provider)!;
    const known = yield* data.inferenceModelSteps(q, provider.name, model);
    const format = formatFor(provider, known?.protocols);
    if (!format) return { reason: "unavailable" } as const;
    yield* data.startHelperSteps(q, { id, workspaceId, purpose, provider: provider.name, model });
    return { route: { format, address: provider.endpoints[format]!, model }, accountIds };
  });
  if (call.reason) return { reason: call.reason };
  const { route, accountIds } = call;
  let tokens = 0,
    refused = false;
  try {
    const key = await host.store.transaction((q) =>
      savedProviderKeySteps(q, host.secretsDir, accountIds),
    );
    if (key === null) return { reason: "no-key" };
    const model = host.model ?? client(route, key, host.fetch);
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
        // Why: A refused key stops the workspace's coding work too, and a 403 can be about one model or prompt.
        if (status === 401) {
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
      if (refused)
        for (const accountId of accountIds)
          yield* data.recordWorkspaceKeyFailureSteps(q, {
            accountId,
            usedUp: false,
            startedAt,
            now: Date.now(),
          });
      yield* data.finishHelperSteps(q, id, tokens);
    });
  }
}
