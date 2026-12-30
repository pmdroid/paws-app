import { ContractResponseError, readBody, send } from "../http-contract";
import { helperContracts, embeddingModel } from "./http-contracts";
export { helperContracts, HTTP_CONTRACTS } from "./http-contracts";
import { generateText, Output, APICallError, NoObjectGeneratedError, type LanguageModel } from "ai";
import { z } from "zod";
import { ulid } from "../core";
import { savedProviderKeySteps } from "../credentials";
import * as data from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { client, formatFor, type Provider } from "./client";

export { keyHasCredit } from "./key-credit";

/* Why: Without a chosen provider no helper runs, so a key saved for coding pays for helpers only once an admin says so. */
const Settings = z.object({
  revision: z.int().default(0),
  enabled: z.boolean().default(true),
  provider: z.string().nullable().default(null),
  model: z.string().default(""),
  embeddingModel: embeddingModel.default(null),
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

export async function helperStatus(store: data.Db, workspaceId: string) {
  return store.transaction(function* (q) {
    return (yield* read(q, workspaceId)).status;
  });
}

export async function helperReady(store: data.Db, workspaceId: string) {
  return (await helperStatus(store, workspaceId)) === "ready";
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
function* modelsSteps(q: data.Q, provider: Provider) {
  return (yield* data.codingModelsSteps(q, provider.name))
    .filter(({ protocols }) => formatFor(provider, protocols))
    .map(({ model }) => model);
}

function* view(q: data.Q, id: string) {
  const { settings, status, used } = yield* read(q, id);
  const providers = [];
  let label = settings.provider;
  for (const provider of q.inference?.providers ?? []) {
    if (provider.name === settings.provider) label = provider.label;
    const { state } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
    providers.push({
      name: provider.name,
      label: provider.label,
      // Why: A provider without an address takes only plan logins, which never pay for helpers.
      state: formatFor(provider) ? state : ("takes-no-key" as const),
      embeddings: Boolean(embeddingFormat(provider)),
      models: yield* modelsSteps(q, provider),
    });
  }
  return { ...settings, label, status, used, providers };
}

export type HelperView = ReturnType<typeof view> extends data.Steps<infer Value> ? Value : never;

function* changeProblemSteps(q: data.Q, host: Host, id: string, next: Settings) {
  const provider = q.inference?.providers.find((entry) => entry.name === next.provider);
  if (!provider) return "no-key";
  if (next.embeddingModel && !embeddingFormat(provider)) return "embedding";
  const { state, accountIds } = yield* data.workspaceProviderKeySteps(q, id, provider.name);
  if (state === "no-key" || state === "provider-off") return "no-key";
  const models = yield* modelsSteps(q, provider);
  if (!next.model || (models.length && !models.includes(next.model))) return "model";
  // Security: A key pasted as the model would be saved in plain text and shown.
  const key = yield* savedProviderKeySteps(q, host.secretsDir, accountIds);
  return key === null ? "no-key" : next.model.includes(key) ? "model" : null;
}

export async function manageHelpers(request: Request, principal: WorkspacePrincipal, host: Host) {
  const contract = request.method === "GET" ? helperContracts.read : helperContracts.update;
  if (!isWorkspaceAdmin(principal.role)) return send(contract, 403, { error: "forbidden" });
  const { store } = host;
  const id = principal.workspaceId;
  try {
    if (request.method === "GET")
      return send(contract, 200, await store.transaction((q) => view(q, id)));
    if (request.method !== "PUT") return send(contract, 405, { error: "method" });
    const json = new Request(request, { headers: { "content-type": "application/json" } });
    const parsed = await readBody(helperContracts.update, json, Number.MAX_SAFE_INTEGER).catch(
      () => null,
    );
    if (!parsed) return send(contract, 400, { error: "invalid" });
    const { revision, ...patch } = parsed;
    const result = await store.transaction(function* (q) {
      const { settings } = yield* read(q, id);
      if (settings.revision !== revision) return "conflict";
      const next = { ...settings, ...patch, revision: revision + 1 };
      const moved = next.provider !== settings.provider;
      if (moved) next.model = patch.model ?? "";
      // Security: A provider change requires fresh permission to send session data.
      if (moved) next.embeddingModel = patch.embeddingModel ?? null;
      if (
        moved ||
        next.model !== settings.model ||
        (next.embeddingModel && next.embeddingModel !== settings.embeddingModel)
      ) {
        const problem = yield* changeProblemSteps(q, host, id, next);
        if (problem) return problem;
      }
      if (settings.embeddingModel && (moved || next.embeddingModel !== settings.embeddingModel))
        yield* data.clearSessionEmbeddingsSteps(q, id);
      yield* data.updateSettingSteps(q, name(id), () => JSON.stringify(next));
      return yield* view(q, id);
    });
    if (typeof result !== "string") return send(contract, 200, result);
    return send(contract, result === "conflict" ? 409 : 400, { error: result });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    // Security: The error may hold the key.
    return send(contract, 503, { error: "unavailable" });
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
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const call = await admit(host, workspaceId, purpose, signal, deadline);
  if (call.reason) return { reason: call.reason };
  const { key, route, usage } = call;
  try {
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
        usage.tokens += result.totalUsage.totalTokens ?? 0;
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
          usage.refused = true;
          return { reason: "refused" } as const;
        }
        if (NoObjectGeneratedError.isInstance(error)) {
          usage.tokens += error.usage?.totalTokens ?? 0;
          if (attempt) return { reason: "invalid-answer" } as const;
        } else if (attempt || !(status === 429 || (status && status >= 500 && status < 600)))
          return { reason: "unavailable" } as const;
      }
    }
  } catch {
    return { reason: "unavailable" } as const;
  } finally {
    await call.finish();
  }
}

async function admit(
  host: Host,
  workspaceId: string,
  purpose: Purpose | "session_embedding",
  signal: AbortSignal,
  deadline: AbortSignal,
  profile?: string,
) {
  const id = ulid();
  const startedAt = Date.now();

  const call = await host.store.transaction(function* (q) {
    const { settings, status, busy, accountIds } = yield* read(q, workspaceId);
    if (status !== "ready") return { reason: status } as const;
    if (busy >= 4) return { reason: "busy" } as const;
    if (deadline.aborted) return { reason: signal.aborted ? "cancelled" : "timeout" } as const;
    const model = profile ? settings.embeddingModel : settings.model;
    if (!model || (profile && profile !== embeddingProfile(settings)))
      return { reason: "off" } as const;
    const provider = q.inference!.providers.find((entry) => entry.name === settings.provider)!;
    const known = profile ? undefined : yield* data.inferenceModelSteps(q, provider.name, model);
    const format = profile ? embeddingFormat(provider) : formatFor(provider, known?.protocols);
    if (!format) return { reason: "unavailable" } as const;
    yield* data.startHelperSteps(q, { id, workspaceId, purpose, provider: provider.name, model });
    return { route: { format, address: provider.endpoints[format]!, model }, accountIds };
  });
  if (call.reason) return { reason: call.reason };
  const { route, accountIds } = call;
  const usage = { tokens: 0, refused: false, usedUp: false };
  const finish = () =>
    host.store.transaction(function* (q) {
      if (usage.refused || usage.usedUp)
        for (const accountId of accountIds)
          yield* data.recordWorkspaceKeyFailureSteps(q, {
            accountId,
            usedUp: usage.usedUp,
            startedAt,
            now: Date.now(),
          });
      yield* data.finishHelperSteps(q, id, usage.tokens);
    });
  try {
    const key = await host.store.transaction((q) =>
      savedProviderKeySteps(q, host.secretsDir, accountIds),
    );
    if (key !== null) return { key, route, usage, finish };
  } catch {
    await finish();
    return { reason: "unavailable" } as const;
  }
  await finish();
  return { reason: "no-key" } as const;
}

const embeddingFormat = (provider: Provider) =>
  formatFor(provider, ["openai-chat", "openai-responses"]);

function embeddingProfile(settings: Settings) {
  return settings.enabled && settings.provider && settings.embeddingModel
    ? JSON.stringify([settings.provider, settings.embeddingModel])
    : null;
}

export function* sessionEmbeddingWorkspacesSteps(q: data.Q) {
  const prefix = name("");
  const workspaces: string[] = [];
  for (const [key, value] of yield* data.readSettingsByPrefixSteps(q, prefix)) {
    if (embeddingProfile(Settings.parse(JSON.parse(value))))
      workspaces.push(key.slice(prefix.length));
  }
  return workspaces;
}

export function* sessionEmbeddingProfileSteps(q: data.Q, workspaceId: string) {
  return embeddingProfile(
    Settings.parse(JSON.parse((yield* data.readSettingSteps(q, name(workspaceId))) ?? "{}")),
  );
}

const vectors = z.array(
  z.object({
    index: z.int().nonnegative(),
    embedding: z.array(z.number()).length(1536),
  }),
);

export async function embedSessionText(
  host: Host,
  input: {
    workspaceId: string;
    profile: string;
    texts: string[];
    signal?: AbortSignal;
    query?: boolean;
  },
) {
  const { workspaceId, profile, texts, signal = new AbortController().signal } = input;
  if (!texts.length || texts.length > 16) return null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(input.query ? 2500 : 30000)]);
  const call = await admit(host, workspaceId, "session_embedding", signal, deadline, profile);
  if (call.reason) return null;
  const { key, route, usage } = call;
  try {
    // Security: The workspace key could have changed since the passages were cleaned.
    if (texts.some((text) => text.includes(key))) return null;
    const response = await (host.fetch ?? fetch)(route.address + "/embeddings", {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ model: route.model, input: texts, encoding_format: "float" }),
      signal: deadline,
    });
    if (!response.ok) {
      usage.refused = response.status === 401;
      usage.usedUp = response.status === 402;
      await response.body?.cancel();
      return null;
    }
    // Why: Charge a conservative estimate if a provider omits usage on a successful call.
    usage.tokens = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    const body = z
      .object({
        data: z.unknown(),
        usage: z
          .object({ total_tokens: z.unknown().optional(), prompt_tokens: z.unknown().optional() })
          .nullish(),
      })
      .parse(await response.json());
    const total = z
      .int()
      .positive()
      .safeParse(body.usage?.total_tokens ?? body.usage?.prompt_tokens);
    if (total.success) usage.tokens = total.data;
    const parsed = vectors.length(texts.length).safeParse(body.data);
    if (!parsed.success) return null;
    const result: number[][] = [];
    for (const { index, embedding } of parsed.data.sort((a, b) => a.index - b.index)) {
      const norm = Math.hypot(...embedding);
      if (index !== result.length || !norm || !Number.isFinite(norm)) return null;
      result.push(embedding.map((value) => value / norm));
    }
    return result;
  } catch {
    // Security: Provider failures can include the key and the submitted text.
    return null;
  } finally {
    await call.finish();
  }
}
